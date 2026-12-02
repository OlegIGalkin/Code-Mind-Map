import * as vscode from 'vscode';
import * as path from 'path';
import { createHash } from 'crypto';

// Utilities for path handling
function getWorkspaceRootForFile(fileFsPath: string): string | undefined {
	const wsFolder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(fileFsPath));
	if (wsFolder) return wsFolder.uri.fsPath;
	const folders = vscode.workspace.workspaceFolders;
	return folders && folders.length > 0 ? folders[0]?.uri.fsPath : undefined;
}

function toWorkspaceRelative(absPath: string): string {
	const root = getWorkspaceRootForFile(absPath);
	if (!root) return absPath; // fallback to absolute if no workspace
	const rel = path.relative(root, absPath);
	// If outside workspace, keep absolute
	return isPathRelative(rel) ? rel : absPath;
}

function toAbsoluteFromWorkspace(filePath: string, contextPath?: string): string {
	let relPath = filePath;
    if (path.isAbsolute(filePath)) {
        const rel = toWorkspaceRelative(filePath);
        if (isPathRelative(rel)) {
            relPath = rel;
        }
        else {
            return filePath
        }
    }
	const base = contextPath ? getWorkspaceRootForFile(contextPath) : (vscode.workspace.workspaceFolders?.[0]?.uri.fsPath);
	return base ? path.join(base, relPath) : relPath;
}

function isPathRelative(rel: string) {
    return rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}

interface WorkspaceAutoSaveState {
    workspaceKey: string;
    folderUris: string[];
    saveUri: string;
    isTemporary: boolean;
}

export async function activate(context: vscode.ExtensionContext) {
    CodeMindMapPanel._context = context;
    await CodeMindMapPanel.recoverWorkspaceAutoSave(context);

    context.subscriptions.push(
        vscode.commands.registerCommand('codeMindMap.openPanel', () => {
            CodeMindMapPanel.createOrShow(context.extensionUri);
        })
    );

    // Register command for adding code to mind map node
    context.subscriptions.push(
        vscode.commands.registerCommand('codeMindMap.addCodeToNode', () => {

            const editor = vscode.window.activeTextEditor;
            if (!editor) {
                vscode.window.showInformationMessage('No active editor');
                return;
            }

            const selection = editor.selection;
            const text = editor.document.getText(selection);
            const line = editor.document.lineAt(selection.active.line);
            const lineText = line.text;

            // If there's no selection, use the current line
            const codeToAdd = text || lineText;

            // Create node data with file information
			const nodeData = {
				fileName: editor.document.fileName.split(/[\/\\]/).pop() || 'untitled',
				filePath: toWorkspaceRelative(editor.document.fileName),
				topLine: selection.active.line + 1
			};

            // If the panel is not open, show it first
            if (!CodeMindMapPanel.CurrentPanel) {
                CodeMindMapPanel.createOrShow(context.extensionUri);
                return;
            }

            // Send the code to the panel
            CodeMindMapPanel.CurrentPanel?.addCodeToNode(codeToAdd, nodeData);
        })
    );

    // Reopen the diagram if it was open before the last reload
    if (
        context.globalState.get<boolean>(CodeMindMapPanel.PANEL_OPEN_KEY)
        || context.workspaceState.get<boolean>(CodeMindMapPanel.PANEL_OPEN_KEY)
    ) {
        CodeMindMapPanel.createOrShow(context.extensionUri);
    }
}

export async function deactivate(): Promise<void> {
    if (CodeMindMapPanel.CurrentPanel) {
        await CodeMindMapPanel._context?.globalState.update(CodeMindMapPanel.PANEL_OPEN_KEY, true);
    }
}

export class CodeMindMapPanel {
    private static _lastSavePath: vscode.Uri | undefined;
    public static CurrentPanel: CodeMindMapPanel | undefined;
    public static _context: vscode.ExtensionContext | undefined;
    public static readonly PANEL_OPEN_KEY = 'panelWasOpen';
    private static readonly WORKSPACE_AUTO_SAVE_STATE_KEY = 'workspaceAutoSaveState';
    private readonly _panel: vscode.WebviewPanel;
    private readonly _extensionUri: vscode.Uri;
    private _disposables: vscode.Disposable[] = [];
    private _lastSelection: { text: string; document: vscode.TextDocument; line: number } | undefined;
    private _lastSelectedNode: { id: string; topic: string; data: any } | undefined;
    private _pendingSaveUri: vscode.Uri | undefined;
    private _pendingSaveIsTemporary = false;
    private _pendingSaveWorkspaceKey: string | undefined;
    private _workspaceTransition: {
        workspaceKey: string;
        saveUri: vscode.Uri;
        isTemporary: boolean;
        timeout: ReturnType<typeof setTimeout>;
    } | undefined;
    private _workspaceIdentityKey: string | undefined;
    private _workspaceFolderUris: string[] = [];
    private _isDisposed = false;
    private _reopenAfterDispose = false;
    private static _sessionMindMapData: string | undefined; // Stores mind map state for restoration across window moves
    private static _sessionMindMapWorkspaceKey: string | undefined;

    private requestExportMindMapData() {
        this._panel.webview.postMessage({ action: 'exportMindMapData' });
    }

    private initiateExportMindMapData() {
        this.setPendingSaveTarget();
        this.requestExportMindMapData();
    }

    private setPendingSaveTarget(uri?: vscode.Uri, isTemporary = false) {
        this._pendingSaveUri = uri ?? CodeMindMapPanel._lastSavePath ?? CodeMindMapPanel.getTemporarySaveUri();
        this._pendingSaveIsTemporary = uri
            ? isTemporary
            : !CodeMindMapPanel._lastSavePath && !!this._pendingSaveUri;
        this._pendingSaveWorkspaceKey = CodeMindMapPanel.getWorkspaceStorageKey();
    }

    private static getWorkspaceFolderUris(): string[] {
        return (vscode.workspace.workspaceFolders ?? [])
            .map(folder => folder.uri.toString())
            .sort();
    }

    private static getFolderStorageKey(folderUris = CodeMindMapPanel.getWorkspaceFolderUris()): string {
        return createHash('sha256').update(folderUris.join('\n')).digest('hex');
    }

    private static getWorkspaceStorageKey(): string | undefined {
        const folders = vscode.workspace.workspaceFolders;
        if (!folders?.length) {
            return undefined;
        }

        const workspaceIdentity = vscode.workspace.workspaceFile?.toString()
            ?? folders.map(folder => folder.uri.toString()).sort().join('\n');
        return createHash('sha256').update(workspaceIdentity).digest('hex');
    }

    private static parseSaveUri(value: string): vscode.Uri {
        const uri = CodeMindMapPanel.isUriString(value)
            ? vscode.Uri.parse(value)
            : vscode.Uri.file(value);
        return CodeMindMapPanel.normalizeStorageUri(uri);
    }

    private static parseConfiguredSaveUri(value: string): vscode.Uri {
        const uri = CodeMindMapPanel.isUriString(value)
            ? vscode.Uri.parse(value)
            : vscode.Uri.file(toAbsoluteFromWorkspace(value));
        return CodeMindMapPanel.normalizeStorageUri(uri);
    }

    private static normalizeStorageUri(uri: vscode.Uri): vscode.Uri {
        if (uri.scheme !== 'vscode-userdata') {
            return uri;
        }

        const storagePath = uri.fsPath.replace(/^[\\/]+(?=[a-zA-Z]:[\\/])/i, '');
        return /^[a-zA-Z]:[\\/]/.test(storagePath)
            ? vscode.Uri.file(storagePath)
            : uri;
    }

    private static isUriString(value: string): boolean {
        return /^[a-zA-Z][a-zA-Z\d+.-]*:/.test(value)
            && !/^[a-zA-Z]:[\\/]/.test(value);
    }

    private static getSavePathSettingValue(uri: vscode.Uri): string {
        return uri.scheme === 'file'
            ? toWorkspaceRelative(uri.fsPath)
            : uri.toString();
    }

    private static getTemporarySaveDirectoryUri(): vscode.Uri | undefined {
        if (!CodeMindMapPanel._context || !CodeMindMapPanel.getWorkspaceStorageKey()) {
            return undefined;
        }
        const storageUri = CodeMindMapPanel.normalizeStorageUri(CodeMindMapPanel._context.globalStorageUri);
        return vscode.Uri.joinPath(storageUri, 'autosave');
    }

    private static getTemporarySaveUri(): vscode.Uri | undefined {
        const workspaceKey = CodeMindMapPanel.getWorkspaceStorageKey();
        if (!workspaceKey || !CodeMindMapPanel._context) {
            return undefined;
        }
        return CodeMindMapPanel.getTemporarySaveUriForKey(workspaceKey);
    }

    private static getTemporarySaveUriForKey(workspaceKey: string): vscode.Uri | undefined {
        if (!CodeMindMapPanel._context) {
            return undefined;
        }
        const storageUri = CodeMindMapPanel.normalizeStorageUri(CodeMindMapPanel._context.globalStorageUri);
        return vscode.Uri.joinPath(
            storageUri,
            'autosave',
            `${workspaceKey}.json`
        );
    }

    public static async recoverWorkspaceAutoSave(context: vscode.ExtensionContext): Promise<void> {
        const currentWorkspaceKey = CodeMindMapPanel.getWorkspaceStorageKey();
        if (!currentWorkspaceKey) {
            return;
        }

        const previousState = context.globalState.get<WorkspaceAutoSaveState>(
            CodeMindMapPanel.WORKSPACE_AUTO_SAVE_STATE_KEY
        );
        const currentFolderUris = CodeMindMapPanel.getWorkspaceFolderUris();
        let migratedSaveUri: vscode.Uri | undefined;
        if (
            previousState
            && previousState.workspaceKey !== currentWorkspaceKey
            && JSON.stringify(previousState.folderUris) === JSON.stringify(currentFolderUris)
        ) {
            const saveUri = previousState.isTemporary
                ? CodeMindMapPanel.getTemporarySaveUri()
                : CodeMindMapPanel.parseSaveUri(previousState.saveUri);
            if (saveUri) {
                try {
                    if (previousState.isTemporary) {
                        const oldSaveUri = CodeMindMapPanel.parseSaveUri(previousState.saveUri);
                        const data = await vscode.workspace.fs.readFile(oldSaveUri);
                        const newDirectory = CodeMindMapPanel.getTemporarySaveDirectoryUri();
                        if (!newDirectory) {
                            return;
                        }
                        await vscode.workspace.fs.createDirectory(newDirectory);
                        await vscode.workspace.fs.writeFile(saveUri, data);
                    }
                    migratedSaveUri = saveUri;
                    await vscode.workspace.getConfiguration('codeMindMap').update(
                        'autoSavePath',
                        CodeMindMapPanel.getSavePathSettingValue(saveUri),
                        vscode.ConfigurationTarget.Workspace
                    );
                } catch (error) {
                    const isMissingTemporarySave = previousState.isTemporary
                        && error instanceof vscode.FileSystemError
                        && error.code === 'FileNotFound';
                    if (!isMissingTemporarySave) {
                        vscode.window.showErrorMessage('Failed to restore mind map after saving the workspace: ' + error);
                        return;
                    }
                }
            }
        } else if (
            !previousState
            && !vscode.workspace.getConfiguration('codeMindMap').get<string>('autoSavePath')
            && vscode.workspace.workspaceFile
        ) {
            const folderKey = CodeMindMapPanel.getFolderStorageKey(currentFolderUris);
            if (folderKey !== currentWorkspaceKey) {
                const oldSaveUri = CodeMindMapPanel.getTemporarySaveUriForKey(folderKey);
                const newSaveUri = CodeMindMapPanel.getTemporarySaveUri();
                const newDirectory = CodeMindMapPanel.getTemporarySaveDirectoryUri();
                if (oldSaveUri && newSaveUri && newDirectory) {
                    let data: Uint8Array | undefined;
                    try {
                        data = await vscode.workspace.fs.readFile(oldSaveUri);
                    } catch (error) {
                        if (!(error instanceof vscode.FileSystemError) || error.code !== 'FileNotFound') {
                            vscode.window.showErrorMessage('Failed to restore mind map after saving the workspace: ' + error);
                            return;
                        }
                    }
                    if (data) {
                        try {
                            await vscode.workspace.fs.createDirectory(newDirectory);
                            await vscode.workspace.fs.writeFile(newSaveUri, data);
                            migratedSaveUri = newSaveUri;
                            await vscode.workspace.getConfiguration('codeMindMap').update(
                                'autoSavePath',
                                CodeMindMapPanel.getSavePathSettingValue(newSaveUri),
                                vscode.ConfigurationTarget.Workspace
                            );
                        } catch (error) {
                            vscode.window.showErrorMessage('Failed to restore mind map after saving the workspace: ' + error);
                            return;
                        }
                    }
                }
            }
        }

        const config = vscode.workspace.getConfiguration('codeMindMap');
        const configuredPath = config.get<string>('autoSavePath');
        const saveUri = configuredPath
            ? CodeMindMapPanel.parseConfiguredSaveUri(configuredPath)
            : migratedSaveUri ?? CodeMindMapPanel.getTemporarySaveUri();
        if (saveUri) {
            await CodeMindMapPanel.storeWorkspaceAutoSaveState(
                saveUri,
                !configuredPath || CodeMindMapPanel.isTemporarySaveUri(saveUri)
            );
        }
    }

    private static isTemporarySaveUri(uri: vscode.Uri): boolean {
        return uri.toString() === CodeMindMapPanel.getTemporarySaveUri()?.toString();
    }

    private static async storeWorkspaceAutoSaveState(
        saveUri: vscode.Uri,
        isTemporary: boolean,
        workspaceKey = CodeMindMapPanel.getWorkspaceStorageKey()
    ): Promise<void> {
        if (!workspaceKey || !CodeMindMapPanel._context) {
            return;
        }
        await CodeMindMapPanel._context.globalState.update(
            CodeMindMapPanel.WORKSPACE_AUTO_SAVE_STATE_KEY,
            {
                workspaceKey,
                folderUris: CodeMindMapPanel.getWorkspaceFolderUris(),
                saveUri: saveUri.toString(),
                isTemporary
            } satisfies WorkspaceAutoSaveState
        );
    }

    public static createOrShow(extensionUri: vscode.Uri) {
        const column = vscode.window.activeTextEditor
            ? vscode.window.activeTextEditor.viewColumn
            : undefined;

        // If we already have a panel, show it
        if (CodeMindMapPanel.CurrentPanel) {
            CodeMindMapPanel.CurrentPanel._panel.reveal(column);
            return;
        }

        CodeMindMapPanel._lastSavePath = undefined;
        const config = vscode.workspace.getConfiguration('codeMindMap');
        const lastSavePath = config.get<string>('autoSavePath');
        if (lastSavePath) {
            const configuredUri = CodeMindMapPanel.parseConfiguredSaveUri(lastSavePath);
            if (!CodeMindMapPanel.isTemporarySaveUri(configuredUri)) {
                CodeMindMapPanel._lastSavePath = configuredUri;
            }
        }

        // Otherwise, create a new panel
        const panel = vscode.window.createWebviewPanel(
            'codeMindMap',
            'Code Mind Map',
            column || vscode.ViewColumn.One,
            {
                enableScripts: true,
                retainContextWhenHidden: true,
                localResourceRoots: [
                    vscode.Uri.joinPath(extensionUri, 'out', 'MindElixir')
                ]
            }
        );

        CodeMindMapPanel.CurrentPanel = new CodeMindMapPanel(panel, extensionUri);
        CodeMindMapPanel._context?.workspaceState.update(CodeMindMapPanel.PANEL_OPEN_KEY, true);
        CodeMindMapPanel._context?.globalState.update(CodeMindMapPanel.PANEL_OPEN_KEY, true);

    }

    private constructor(panel: vscode.WebviewPanel, extensionUri: vscode.Uri) {
        this._panel = panel;
        this._extensionUri = extensionUri;
        this._panel.webview.html = this._getHtmlForWebview(this._panel.webview, extensionUri);
        
        // Open dev tools on startup
        //vscode.commands.executeCommand('workbench.action.webview.openDeveloperTools');
        
        // Initialize _lastSelection if there's an active selection
        const initialEditor = vscode.window.activeTextEditor;
        if (initialEditor) {
            const selection = initialEditor.selection;
            if (!selection.isEmpty) {
                const text = initialEditor.document.getText(selection);
                this._lastSelection = {
                    text,
                    document: initialEditor.document,
                    line: selection.active.line
                };
                // Enable the button when there's a selection
                this._panel.webview.postMessage({
                    action: 'enableAddCodeButton'
                });
            }
        }

        // Track selection changes in any editor
        vscode.window.onDidChangeTextEditorSelection(e => {
            const selection = e.selections[0];
            if (selection && !selection.isEmpty) {
                const text = e.textEditor.document.getText(selection);
                this._lastSelection = {
                    text,
                    document: e.textEditor.document,
                    line: selection.active.line
                };
                // Enable the button when there's a selection
                this._panel.webview.postMessage({
                    action: 'enableAddCodeButton'
                });
            } else {
                // Disable the button when there's no selection
                this._panel.webview.postMessage({
                    action: 'disableAddCodeButton'
                });
            }
        }, null, this._disposables);

        // Also check initial selection state
        const editor = vscode.window.activeTextEditor;
        if (editor) {
            const selection = editor.selection;
            if (!selection.isEmpty) {
                this._panel.webview.postMessage({
                    action: 'enableAddCodeButton'
                });
            } else {
                this._panel.webview.postMessage({
                    action: 'disableAddCodeButton'
                });
            }
        }

        this._panel.onDidDispose(() => this.dispose(true), null, this._disposables);

        // Handle messages from the webview
        this._panel.webview.onDidReceiveMessage(
            async message => {
                switch (message.action) {
                    case 'initMindMap':
                        if (!await CodeMindMapPanel.loadDataFromLastSavePath(this._panel)) {
                            if (
                                CodeMindMapPanel._sessionMindMapData
                                && CodeMindMapPanel._sessionMindMapWorkspaceKey === CodeMindMapPanel.getWorkspaceStorageKey()
                            ) {
                                this.importMindMapData(CodeMindMapPanel._sessionMindMapData);
                            }
                        }
                        break;

                    case 'openDevTools':
                        vscode.commands.executeCommand('workbench.action.webview.openDeveloperTools');
                        break;

                    case 'nodeSelected':
                        // Store the selected node data
                        this._lastSelectedNode = {
                            id: message.nodeId,
                            topic: message.nodeTopic,
                            data: message.nodeData
                        };
                        // Enable/disable buttons based on node selection
                        if (message.nodeData) {
                            this._panel.webview.postMessage({
                                action: 'enableGoToCode'
                            });
                        } else {
                            this._panel.webview.postMessage({
                                action: 'disableGoToCode'
                            });
                        }
                        break;

                    case 'addCodeToNode':
                        if (this._lastSelection) {
                            // Use the last selected text
                            const nodeData = {
								fileName: this._lastSelection.document.fileName.split(/[\/\\]/).pop(),
								filePath: toWorkspaceRelative(this._lastSelection.document.fileName),
								topLine: this._lastSelection.line + 1
							};

                            this._panel.webview.postMessage({
                                action: 'addChildNode',
                                code: this._lastSelection.text,
                                nodeData: nodeData
                            });
                        } else {
                            // Fallback to current editor if no last selection
                            const editor = vscode.window.activeTextEditor;
                            if (!editor) {
                                vscode.window.showInformationMessage('No active editor');
                                return;
                            }

                            const selection = editor.selection;
                            const text = editor.document.getText(selection);
                            const line = editor.document.lineAt(selection.active.line);
                            const lineText = line.text;

                            // If there's no selection, use the current line
                            const codeToAdd = text || lineText;

                            const nodeData = {
								fileName: editor.document.fileName.split(/[\/\\]/).pop() || 'untitled',
								filePath: toWorkspaceRelative(editor.document.fileName),
								topLine: selection.active.line + 1
							};

                            this._panel.webview.postMessage({
                                action: 'addChildNode',
                                code: codeToAdd,
                                nodeData: nodeData
                            });
                        }
                        break;

                    case 'goToCode':
                        if (this._lastSelectedNode?.topic && this._lastSelectedNode?.data) {
                            await this.navigateToCode({ code: this._lastSelectedNode.topic, data: this._lastSelectedNode.data });
                        }
                        break;

                    case 'saveMindMap':
                        const saveUri = await vscode.window.showSaveDialog({
                            filters: {
                                'JSON files': ['json']
                            },
                            title: 'Save Mind Map As',
                            defaultUri: CodeMindMapPanel._lastSavePath || vscode.Uri.file('CodeMindMap.json')
                        });

                        if (saveUri) {
                            // Store the last save path
                            CodeMindMapPanel._lastSavePath = saveUri;
                            // Save to workspace settings if available
                            await this.SaveToWorkspaceSettings();
                            // Store the save URI for later use
                            this.setPendingSaveTarget(saveUri);
                            // Request mind map data from the webview
                            this.requestExportMindMapData();
                        }
                        break;

                    case 'exportedMindMapData':
                        if (typeof message.data === 'string') {
                            CodeMindMapPanel._sessionMindMapData = message.data;
                            const pendingSaveUri = this._pendingSaveUri;
                            const pendingSaveIsTemporary = this._pendingSaveIsTemporary;
                            const pendingSaveWorkspaceKey = this._pendingSaveWorkspaceKey;
                            this._pendingSaveUri = undefined;
                            this._pendingSaveIsTemporary = false;
                            this._pendingSaveWorkspaceKey = undefined;
                            CodeMindMapPanel._sessionMindMapWorkspaceKey = pendingSaveWorkspaceKey
                                ?? CodeMindMapPanel.getWorkspaceStorageKey();
                            if (pendingSaveUri) {
                                try {
                                    await this.writeMindMapData(
                                        pendingSaveUri,
                                        message.data,
                                        pendingSaveIsTemporary
                                    );
                                    await CodeMindMapPanel.storeWorkspaceAutoSaveState(
                                        pendingSaveUri,
                                        pendingSaveIsTemporary,
                                        pendingSaveWorkspaceKey
                                    );
                                    if (
                                        this._workspaceTransition
                                        && this._workspaceTransition.saveUri.toString() === pendingSaveUri.toString()
                                    ) {
                                        clearTimeout(this._workspaceTransition.timeout);
                                        const transition = this._workspaceTransition;
                                        this._workspaceTransition = undefined;
                                        await this.finishWorkspaceTransition(transition);
                                    }
                                } catch (error) {
                                    vscode.window.showErrorMessage('Failed to save mind map: ' + error);
                                }
                            }
                        }
                        break;

                    case 'loadMindMap':
                        const openUri = await vscode.window.showOpenDialog({
                            filters: {
                                'Mind Map files': ['json', 'txt']
                            },
                            title: 'Load Mind Map',
                            canSelectMany: false,
                            defaultUri: CodeMindMapPanel._lastSavePath || vscode.Uri.file('CodeMindMap.json')
                        });

                        if (openUri && openUri[0]) {
                            try {
                                const fileContent = await vscode.workspace.fs.readFile(openUri[0]);

                                const data = new TextDecoder().decode(fileContent);

                                // Store the last path
                                CodeMindMapPanel._lastSavePath = openUri[0];
                                await this.SaveToWorkspaceSettings();

                                CodeMindMapPanel._sessionMindMapData = data;
                                CodeMindMapPanel._sessionMindMapWorkspaceKey = CodeMindMapPanel.getWorkspaceStorageKey();
                                await CodeMindMapPanel.storeWorkspaceAutoSaveState(openUri[0], false);
                                this.importMindMapData(data);

                            } catch (error) {
                                vscode.window.showErrorMessage('Failed to load mind map data: ' + error);
                            }
                        }
                        break;

                    case 'nodeNavigate':
                        if (message.nodeTopic && message.nodeData) {
                            await this.navigateToCode({ code: message.nodeTopic, data: message.nodeData });
                        }
                        break;

                    case 'newMindMap':
                        const result = await vscode.window.showWarningMessage(
                            'Create a new code mind map?',
                            { modal: true },
                            'OK'
                        );
                        
                        if (result === 'OK') {
                            CodeMindMapPanel._lastSavePath = undefined;
                            await this.clearWorkspaceAutoSavePath();
                            CodeMindMapPanel._sessionMindMapData = undefined;
                            CodeMindMapPanel._sessionMindMapWorkspaceKey = CodeMindMapPanel.getWorkspaceStorageKey();
                            this._pendingSaveUri = undefined;
                            this.setPendingSaveTarget(
                                CodeMindMapPanel.getTemporarySaveUri(),
                                true
                            );
                            await this._panel.webview.postMessage({
                                action: 'resetMindMap'
                            });
                            this.requestExportMindMapData();
                        }
                        break;

                    case 'mindMapOperation':
                        console.debug('mindMapOperation received: ' + message.operationName);
                        console.debug('Last save path:', CodeMindMapPanel._lastSavePath);
                        
                        this.initiateExportMindMapData();
                        break;

                    case 'toggleColorScheme':
                        this._panel.webview.postMessage({
                            action: 'toggleColorScheme'
                        });
                        this.initiateExportMindMapData();
                        break;

                    case 'nodeCopy':
                        await this.copyToClipboard(message.nodeTopic);
                        break;
                }
            },
            null,
            this._disposables
        );

        this._workspaceIdentityKey = CodeMindMapPanel.getWorkspaceStorageKey();
        this._workspaceFolderUris = CodeMindMapPanel.getWorkspaceFolderUris();
        const identityCheck = setInterval(() => this.checkWorkspaceIdentity(), 500);
        this._disposables.push({ dispose: () => clearInterval(identityCheck) });
        this._disposables.push(
            vscode.workspace.onDidChangeWorkspaceFolders(() => this.checkWorkspaceIdentity())
        );
    }

    private checkWorkspaceIdentity() {
        const workspaceKey = CodeMindMapPanel.getWorkspaceStorageKey();
        const folderUris = CodeMindMapPanel.getWorkspaceFolderUris();
        if (workspaceKey === this._workspaceIdentityKey) {
            return;
        }

        const previousFolderUris = this._workspaceFolderUris;
        const previousWorkspaceKey = this._workspaceIdentityKey;
        this._workspaceIdentityKey = workspaceKey;
        this._workspaceFolderUris = folderUris;

        if (
            !workspaceKey
            || !previousWorkspaceKey
            || JSON.stringify(previousFolderUris) !== JSON.stringify(folderUris)
            || this._workspaceTransition
        ) {
            return;
        }

        const saveUri = CodeMindMapPanel._lastSavePath
            ?? CodeMindMapPanel.getTemporarySaveUri();
        if (!saveUri) {
            return;
        }

        const isTemporary = !CodeMindMapPanel._lastSavePath;
        const timeout = setTimeout(async () => {
            const transition = this._workspaceTransition;
            if (!transition || transition.workspaceKey !== workspaceKey) {
                return;
            }
            this._workspaceTransition = undefined;
            this._pendingSaveUri = undefined;
            this._pendingSaveWorkspaceKey = undefined;
            const data = CodeMindMapPanel._sessionMindMapData;
            if (!data) {
                vscode.window.showErrorMessage('Could not preserve the mind map while saving the workspace.');
                return;
            }
            try {
                await this.writeMindMapData(transition.saveUri, data, transition.isTemporary);
                await CodeMindMapPanel.storeWorkspaceAutoSaveState(
                    transition.saveUri,
                    transition.isTemporary,
                    transition.workspaceKey
                );
                await this.finishWorkspaceTransition(transition);
            } catch (error) {
                vscode.window.showErrorMessage('Failed to preserve the mind map while saving the workspace: ' + error);
            }
        }, 2000);

        this._workspaceTransition = {
            workspaceKey,
            saveUri,
            isTemporary,
            timeout
        };
        this.setPendingSaveTarget(saveUri, isTemporary);
        this.requestExportMindMapData();
    }

    private async writeMindMapData(uri: vscode.Uri, data: string, isTemporary: boolean): Promise<void> {
        if (isTemporary) {
            const temporaryDirectory = CodeMindMapPanel.getTemporarySaveDirectoryUri();
            if (temporaryDirectory) {
                await vscode.workspace.fs.createDirectory(temporaryDirectory);
            }
        }
        await vscode.workspace.fs.writeFile(uri, new TextEncoder().encode(data));
    }

    private async finishWorkspaceTransition(transition: {
        workspaceKey: string;
        saveUri: vscode.Uri;
        isTemporary: boolean;
        timeout: ReturnType<typeof setTimeout>;
    }): Promise<void> {
        if (this._isDisposed || CodeMindMapPanel.getWorkspaceStorageKey() !== transition.workspaceKey) {
            return;
        }
        await this.SaveToWorkspaceSettings(transition.saveUri);
        await CodeMindMapPanel.storeWorkspaceAutoSaveState(
            transition.saveUri,
            transition.isTemporary,
            transition.workspaceKey
        );
        this._reopenAfterDispose = true;
        this._panel.dispose();
    }

    private importMindMapData(data: string) {
        this._panel.webview.postMessage({
            action: 'importMindMapData',
            data: data
        });
    }

    private static async loadDataFromLastSavePath(panel: vscode.WebviewPanel): Promise<boolean> {
        const isTemporary = !CodeMindMapPanel._lastSavePath;
        const saveUri = CodeMindMapPanel._lastSavePath ?? CodeMindMapPanel.getTemporarySaveUri();
        if (!saveUri) {
            return false;
        }
        try {
            const fileContent = await vscode.workspace.fs.readFile(saveUri);
            const data = new TextDecoder().decode(fileContent);
            CodeMindMapPanel._sessionMindMapData = data;
            CodeMindMapPanel._sessionMindMapWorkspaceKey = CodeMindMapPanel.getWorkspaceStorageKey();
            panel.webview.postMessage({
                action: 'importMindMapData',
                data
            });
            return true;
        } catch (error) {
            if (
                isTemporary
                && error instanceof vscode.FileSystemError
                && error.code === 'FileNotFound'
            ) {
                return false;
            }
            vscode.window.showErrorMessage('Failed to load mind map: ' + error);
            return true;
        }
    }

    private async copyToClipboard(text: string) {
        try {
            await vscode.env.clipboard.writeText(text);
            //vscode.window.showInformationMessage('Text copied to clipboard!');
        } catch (error) {
            vscode.window.showErrorMessage('Failed to copy to clipboard');
        }
    }

    private async SaveToWorkspaceSettings(saveUri?: vscode.Uri) {
        const targetUri = saveUri
            ?? CodeMindMapPanel._lastSavePath
            ?? CodeMindMapPanel.getTemporarySaveUri();
        if (!targetUri) {
            return;
        }
        const workspaceFolders = vscode.workspace.workspaceFolders;
        if (workspaceFolders && workspaceFolders.length > 0) {
            const config = vscode.workspace.getConfiguration('codeMindMap');
            const savePath = CodeMindMapPanel.getSavePathSettingValue(targetUri);
            await config.update('autoSavePath', savePath, vscode.ConfigurationTarget.Workspace);
        }
    }

    private async clearWorkspaceAutoSavePath() {
        if (!vscode.workspace.workspaceFolders?.length) {
            return;
        }
        const config = vscode.workspace.getConfiguration('codeMindMap');
        await config.update('autoSavePath', '', vscode.ConfigurationTarget.Workspace);
    }

    private async navigateToCode({ code, data }: { code: string; data: any; }) {
        try {
            const { filePath, topLine } = data;
            const absPath = toAbsoluteFromWorkspace(filePath, this._lastSelection?.document.fileName);
            
            // Check if file exists
            if (!await this.fileExists(absPath)) {
                vscode.window.showErrorMessage(`File not found: ${absPath}`);
                return;
            }
            
            // Parse search pattern
            const searchLines = this.parseSearchPattern(code);
            if (searchLines.length === 0) {
                vscode.window.showWarningMessage('Search code is empty');
                return;
            }
            
            // Get or create editor
            const editor = await this.getOrCreateEditor(absPath);
            if (!editor) return;
            
            // Search with configurable options (could come from extension settings)
            const searchOptions = {
                exactMatch: false, // Could be from config
                ignoreCase: true,  // Could be from config
                trimSearchLines: false // Preserve whitespace in search
            };
            
            const foundLine = this.findCodeWithOptions(
                editor.document, 
                searchLines, 
                searchOptions
            );
            
            // Navigate or show appropriate message
            await this.navigateToFoundLine(editor, foundLine, topLine);
            
        } catch (error) {
            const errorMessage = error instanceof Error ? error.message : String(error);
            vscode.window.showErrorMessage(`Navigation failed: ${errorMessage}`);
        }
    }

    private async fileExists(filePath: string): Promise<boolean> {
        try {
            await vscode.workspace.fs.stat(vscode.Uri.file(filePath));
            return true;
        } catch {
            return false;
        }
    }

    private parseSearchPattern(code: string): string[] {
        const lines = code.split(/\r\n|\r|\n/);
        
        // Remove trailing empty lines but keep internal ones as placeholders
        let lastNonEmpty = -1;
        for (let i = 0; i < lines.length; i++) {
            if (lines[i].trim() !== '') {
                lastNonEmpty = i;
            }
        }
        
        return lastNonEmpty >= 0 ? lines.slice(0, lastNonEmpty + 1) : [];
    }

    private async getOrCreateEditor(filePath: string): Promise<vscode.TextEditor | undefined> {
        const targetUri = vscode.Uri.file(filePath);
        
        // Check if already open in any visible editor
        for (const editor of vscode.window.visibleTextEditors) {
            if (editor.document.uri.fsPath === targetUri.fsPath) {
                return editor;
            }
        }
        
        // Check all tabs (including non-visible)
        let viewColumn: vscode.ViewColumn | undefined;
        for (const group of vscode.window.tabGroups.all) {
            for (const tab of group.tabs) {
                const input: any = tab.input;
                const uris: vscode.Uri[] = [];
                if (input?.uri) uris.push(input.uri);
                if (input?.original) uris.push(input.original);
                if (input?.modified) uris.push(input.modified);
                
                if (uris.some(u => u?.fsPath === targetUri.fsPath)) {
                    viewColumn = group.viewColumn;
                    break;
                }
            }
            if (viewColumn) break;
        }
        
        // Open the document
        const document = await vscode.workspace.openTextDocument(filePath);
        const showOptions = viewColumn ? 
            { viewColumn, preserveFocus: false, preview: false } : 
            undefined;
        
        return vscode.window.showTextDocument(document, showOptions);
    }

    private findCodeWithOptions(
        document: vscode.TextDocument, 
        searchLines: string[], 
        options: { exactMatch: boolean; ignoreCase: boolean; trimSearchLines: boolean }
    ): number {
        const lineCount = document.lineCount;
        
        // Pre-process search lines based on options
        const processedSearchLines = searchLines.map(line => {
            let result = line;
            if (options.trimSearchLines) {
                result = result.trim();
            }
            if (options.ignoreCase) {
                result = result.toLowerCase();
            }
            return { original: line, processed: result, isEmpty: result.trim() === '' };
        });
        
        // Early exit if search pattern is longer than document
        if (processedSearchLines.length > lineCount) {
            return 0;
        }
        
        // Get document lines with preprocessing
        const documentLines: string[] = [];
        for (let i = 0; i < lineCount; i++) {
            let lineText = document.lineAt(i).text;
            if (options.ignoreCase) {
                lineText = lineText.toLowerCase();
            }
            documentLines.push(lineText);
        }
        
        // Moving window search
        for (let startLine = 0; startLine <= lineCount - processedSearchLines.length; startLine++) {
            let allLinesMatch = true;
            
            for (let i = 0; i < processedSearchLines.length; i++) {
                const searchLineInfo = processedSearchLines[i];
                const documentLine = documentLines[startLine + i];
                
                // Skip empty search lines (wildcards)
                if (searchLineInfo.isEmpty) {
                    continue;
                }
                
                let lineMatches: boolean;
                
                if (options.exactMatch) {
                    // Exact comparison
                    if (options.trimSearchLines) {
                        lineMatches = documentLine.trim() === searchLineInfo.processed;
                    } else {
                        lineMatches = documentLine === searchLineInfo.processed;
                    }
                } else {
                    // Substring search
                    if (options.trimSearchLines) {
                        lineMatches = documentLine.trim().includes(searchLineInfo.processed);
                    } else {
                        lineMatches = documentLine.includes(searchLineInfo.processed);
                    }
                }
                
                if (!lineMatches) {
                    allLinesMatch = false;
                    break;
                }
            }
            
            if (allLinesMatch) {
                return startLine + 1; // 1-based line number
            }
        }
        
        return 0; // Not found
    }

    private async navigateToFoundLine(
        editor: vscode.TextEditor, 
        foundLine: number, 
        fallbackLine?: number
    ) {
        let lineToNavigate: number;
        
        if (foundLine > 0) {
            lineToNavigate = foundLine;
        } else if (fallbackLine && fallbackLine > 0) {
            lineToNavigate = fallbackLine;
        } else {
            vscode.window.showInformationMessage('Code not found code in file');
            return;
        }
        
        // Ensure line is within bounds
        const lineCount = editor.document.lineCount;
        const targetLine = Math.max(1, Math.min(lineToNavigate, lineCount)) - 1;
        
        const line = editor.document.lineAt(targetLine);
        const position = new vscode.Position(targetLine, line.firstNonWhitespaceCharacterIndex);
        
        editor.selection = new vscode.Selection(position, position);
        
        await editor.revealRange(
            new vscode.Range(position, position),
            vscode.TextEditorRevealType.InCenter
        );
    }

    public dispose(panelAlreadyDisposed = false) {
        if (this._isDisposed) {
            return;
        }
        this._isDisposed = true;
        if (this._workspaceTransition) {
            clearTimeout(this._workspaceTransition.timeout);
            this._workspaceTransition = undefined;
        }
        const reopenAfterDispose = this._reopenAfterDispose;
        CodeMindMapPanel.CurrentPanel = undefined;
        CodeMindMapPanel._context?.workspaceState.update(CodeMindMapPanel.PANEL_OPEN_KEY, false);
        CodeMindMapPanel._context?.globalState.update(CodeMindMapPanel.PANEL_OPEN_KEY, false);
        if (!panelAlreadyDisposed) {
            this._panel.dispose();
        }
        while (this._disposables.length) {
            const x = this._disposables.pop();
            if (x) {
                x.dispose();
            }
        }
        if (reopenAfterDispose) {
            CodeMindMapPanel.createOrShow(this._extensionUri);
        }
    }

    private _getHtmlForWebview(webview: vscode.Webview, extensionUri: vscode.Uri): string {
        // Get URI for local MindElixir library
        const mindElixirFileUri = vscode.Uri.joinPath(extensionUri, 'out', 'MindElixir', 'MindElixir.js');
        const mindElixirUri = webview.asWebviewUri(mindElixirFileUri);
        const mindElixirStyleFileUri = vscode.Uri.joinPath(extensionUri, 'out', 'MindElixir', 'MindElixir.css');
        const mindElixirStyleUri = webview.asWebviewUri(mindElixirStyleFileUri);

        return `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Code Mind Map</title>
    <link rel="stylesheet" href="${mindElixirStyleUri}">
    <style>
        html, body { 
            height: 100%; 
            margin: 0; 
            padding: 0; 
            background: #1e1e1e; 
            color: #fff; 
        }
        #container { 
            height: 100vh; 
            display: flex; 
            flex-direction: column; 
        }
        #map {
            width: 100%;
            height: calc(100vh - 48px);
        }
        .mm-btn {
            background: #333;
            border: none;
            border-radius: 4px;
            margin: 2px;
            padding: 4px 6px;
            display: flex;
            align-items: center;
            cursor: pointer;
            transition: background 0.2s;
        }
        .mm-btn:disabled {
            opacity: 0.5;
            cursor: not-allowed;
        }
        .mm-btn:hover:not(:disabled) {
            background: #444;
        }
        .mm-icon {
            display: flex;
            align-items: center;
            justify-content: center;
            color: #b3b3b3;
            font-size: 18px;
        }
        .mm-label {
            display: none;
            margin-left: 6px;
            color: #fff;
            font-size: 13px;
        }
        .hidden {
            display: none !important;
        }
        /* Root node: match the same padding-to-font ratio as level-1 nodes.
           Level-1 uses 8px/25px padding with 14px font (ratios 0.57v / 1.79h).
           Root has 25px font, so target: 14px vertical / 45px horizontal. */
        .map-container me-root me-tpc {
            padding: 14px 45px !important;
        }

        /* Status indicator styles */
        /* Root (45px horizontal padding) and level-1 (25px padding) already have enough room for the icon */
        .map-container me-tpc {
            position: relative;
        }
        /* Level-2+ nodes: always reserve icon space so text never shifts when status changes.
           mind.linkDiv() is called after applying statuses to redraw lines at the new sizes. */
        .map-container me-children me-parent me-tpc {
            padding-left: 20px;
            box-sizing: border-box;
        }
        .map-container me-tpc[data-status="completed"] {
            text-decoration: line-through;
        }
        .map-container me-tpc[data-status="completed"] > .text {
            text-decoration: line-through !important;
        }
        .map-container me-tpc[data-status]::before {
            position: absolute;
            left: 2px; /* level-2+: within the 20px padding we add */
            top: 50%;
            transform: translateY(-50%);
            width: 14px;
            text-align: center;
            font-weight: bold;
        }
        /* Center icon in the existing left padding for root (45px) and level-1 (25px) */
        .map-container me-root me-tpc[data-status]::before {
            left: 16px; /* (45px - 14px) / 2 */
        }
        .map-container me-main > me-wrapper > me-parent > me-tpc[data-status]::before {
            left: 6px; /* (25px - 14px) / 2 */
        }
        .map-container me-tpc[data-status="in-progress"]::before {
            content: '⟳';
            color: #ff9800;
        }
        .map-container me-tpc[data-status="completed"]::before {
            content: '✓';
            color: #4caf50;
        }
    </style>
</head>
<body>
    <div id="container">
        <div style="display: flex; gap: 4px; padding: 8px; background: #222; border-bottom: 1px solid #444;">
            <!-- Add Code Node -->
            <button class="mm-btn" id="addCodeNodeBtn" title="Add the selected code as a mindmap node" disabled>
                <span class="mm-icon" aria-label="Add">➕</span>
                <span class="mm-label">Add Code Linked Node</span>
            </button>
            <!-- Go To Linked Code -->
            <button class="mm-btn" id="goToCodeBtn" title="Jump to code linked with the node" disabled>
                <span class="mm-icon" aria-label="Go to link">🔗</span>
                <span class="mm-label">Jump To Linked Code</span>
            </button>
            <!-- New Code Mind Map -->
            <button class="mm-btn" id="newMindMapBtn" title="Create a new code mind map">
                <span class="mm-icon" aria-label="New">🆕</span>
                <span class="mm-label">New Code Mind Map</span>
            </button>
            <!-- Open Dev Tools -->
            <button class="mm-btn hidden" id="openDevToolsBtn" title="Open dev tools">
                <span class="mm-icon" aria-label="Dev tools">🛠️</span>
                <span class="mm-label">Open Dev Tools</span>
            </button>
            <!-- Auto-Save As -->
            <button class="mm-btn" id="saveMindMapBtn" title="Automatically save your mind map as...">
                <span class="mm-icon" aria-label="Save">💾</span>
                <span class="mm-label">Auto-Save As...</span>
            </button>
            <!-- Load and Link Mind Map Data -->
            <button class="mm-btn" id="loadMindMapBtn" title="Load and link your mind map data to...">
                <span class="mm-icon" aria-label="Load">📂</span>
                <span class="mm-label">Load and Link Mind Map Data</span>
            </button>
            <!-- Toggle Color Scheme -->
            <button class="mm-btn" id="toggleColorSchemeBtn" title="Toggle between Light and Dark color scheme">
                <span class="mm-icon" aria-label="Color palette">🎨</span>
                <span class="mm-label">Toggle Color Scheme</span>
            </button>
        </div>
        <div id="map"></div>
    </div>

    <script type="module">
        import MindElixir from '${mindElixirUri}';
        const vscode = acquireVsCodeApi();

        let mind, data, themeManager, lastSelectedNode;
        let pendingImport = null; // stores importMindMapData payload received before mind is ready
        let linkDivDebounceTimer = null; // debounce timer for the linkDiv bus event
        let scheduleRafHandle = null;
        let scheduleTimerHandle = null;

        function initMindMap() {
            const options = {
                el: '#map',
                allowUndo: true,
                toolBar: true,
                contextMenu: {
                    extend: [
                        {
                            name: '⟳ In Progress',
                            onclick: () => {
                                const node = mind.currentNode?.nodeObj;
                                if (!node) return;
                                node.data = node.data || {};
                                node.data.status = 'in-progress';
                                updateNodeStatus(node);
                                vscode.postMessage({ action: 'mindMapOperation', operationName: 'updateNodeStatus' });
                                const cm = document.querySelector('.map-container > .context-menu'); if (cm) cm.hidden = true;
                            }
                        },
                        {
                            name: '✓ Completed',
                            onclick: () => {
                                const node = mind.currentNode?.nodeObj;
                                if (!node) return;
                                node.data = node.data || {};
                                node.data.status = 'completed';
                                updateNodeStatus(node);
                                vscode.postMessage({ action: 'mindMapOperation', operationName: 'updateNodeStatus' });
                                const cm = document.querySelector('.map-container > .context-menu'); if (cm) cm.hidden = true;
                            }
                        },
                        {
                            name: '✕ Clear Status',
                            onclick: () => {
                                const node = mind.currentNode?.nodeObj;
                                if (!node) return;
                                node.data = node.data || {};
                                delete node.data.status;
                                updateNodeStatus(node);
                                vscode.postMessage({ action: 'mindMapOperation', operationName: 'updateNodeStatus' });
                                const cm = document.querySelector('.map-container > .context-menu'); if (cm) cm.hidden = true;
                            }
                        },
                    ]
                },
                view: {
                    beforeSelect(el, node) {
                        mind.currentNode = node;
                        return true;
                    }
                }
            };

            const LIGHT_THEME = {
                        name: 'Light',
                        // Updated color palette with more vibrant colors
                        palette: ['#dd7878', '#ea76cb', '#8839ef', '#e64553', '#fe640b', '#df8e1d', '#40a02b', '#209fb5', '#1e66f5', '#7287fd'],
                        // Enhanced CSS variables for better styling control
                        cssVar: {
                            '--node-gap-x': '30px',
                            '--node-gap-y': '10px',
                            '--main-gap-x': '32px',
                            '--main-gap-y': '12px',
                            '--root-radius': '30px',
                            '--main-radius': '20px',
                            '--root-color': '#ffffff',
                            '--root-bgcolor': '#4c4f69',
                            '--root-border-color': 'rgba(0, 0, 0, 0)',
                            '--main-color': '#444446',
                            '--main-bgcolor': '#ffffff',
                            '--topic-padding': '3px',
                            '--color': '#333333',
                            '--bgcolor': '#f6f6f6',
                            '--selected': '#4dc4ff',
                            '--panel-color': '#444446',
                            '--panel-bgcolor': '#ffffff',
                            '--panel-border-color': '#eaeaea',
                            '--map-padding': '50px 80px',
                            'font-size': '14px',
                            'font-family':'Verdana',
                        },
                      };

            const DARK_THEME = {
                        name: 'Dark',
                        // Updated color palette with more vibrant colors
                        palette: ['#848FA0', '#748BE9', '#D2F9FE', '#4145A5', '#789AFA', '#706CF4', '#EF987F', '#775DD5', '#FCEECF', '#DA7FBC'],
                        // Enhanced CSS variables for better styling control
                        cssVar: {
                            '--node-gap-x': '30px',
                            '--node-gap-y': '10px',
                            '--main-gap-x': '32px',
                            '--main-gap-y': '12px',
                            '--root-radius': '30px',
                            '--main-radius': '20px',
                            '--root-color': '#ffffff',
                            '--root-bgcolor': '#4c4f69',
                            '--root-border-color': 'rgba(0, 0, 0, 0)',
                            '--main-color': '#ffffff',
                            '--main-bgcolor': '#4c4f69',
                            '--topic-padding': '3px',
                            '--color': '#E0E0E0',
                            '--bgcolor': '#252526',
                            '--selected': '#4dc4ff',
                            '--panel-color': '#ffffff',
                            '--panel-bgcolor': '#2d3748',
                            '--panel-border-color': '#696969',
                            '--map-padding': '50px 80px',
                            'font-size': '14px',
                            'font-family':'Verdana',
                        },
                      };

            themeManager = {
                themes: {
                    Light: LIGHT_THEME,
                    Dark: DARK_THEME,
                },
                
                getTheme(themeName) {
                    return this.themes[themeName];
                },

                contains(themeName) {
                        return this.themes.hasOwnProperty(themeName);
                    },

                getAvailableThemes() {
                        return Object.keys(this.themes);
                    },
            };

            data = {
                nodeData: {
                    id: 'me-root',
                    topic: 'Code Mind Map',
                    children: [
                        {
                            topic: 'Code',
                            id: 'bd1f03fee1f63bc6',
                            direction: 0,
                            expanded: true,
                            children: [
                                {
                                    topic: 'Ctrl+2, Ctrl+2 — add the selected code (line under the caret) as a node linked to the code.',
                                    id: 'bd1f07c598e729dc',
                                    expanded: true,
                                    children: [
                                        {
                                            topic: 'Only opens the extension panel if it is closed.',
                                            id: 'bd1bae68e0ab186e',
                                        },
                                    ],
                                },
                                {
                                    topic: 'Ctrl+click on a node - jump to the code linked to the node.',
                                    id: 'bd1bb4b14d6697c3',
                                },
                                {
                                    topic: 'Use the toolbar button to save the map to an autosave file so you can continue saving changes.',
                                    id: 'bd1babdd5c18a7a2',
                                },
                                {
                                    topic: 'The path to the autosave file is stored in the workspace settings (.code-workspace).',
                                    id: 'bd1ba81d9bc95a7e',
                                },
                            ],
                        },
                        {
                            topic: 'Mind Map',
                            id: 'bd1b66c4b56754d9',
                            direction: 1,
                            expanded: true,
                            children: [
                                {
                                    topic: 'Ctrl/Alt+Scroll - Zoom in/out',
                                    id: 'bd1c1cb51e6745d3',
                                },
                                {
                                    topic: 'Shift+Scroll - Scroll horizontally',
                                    id: '16710cea5cfb50712c8832676b87d2cc',
                                },
                                {
                                    topic: 'Right Click+Drag - Move the mind map',
                                    id: 'bd1c1e12fd603ff6',
                                },
                                {
                                    topic: 'Tab - Create a child node',
                                    id: 'bd1b6892bcab126a',
                                },
                                {
                                    topic: 'Enter - Create a sibling node',
                                    id: 'bd1b6b632a434b27',
                                },
                                {
                                    topic: 'Del - Remove a node',
                                    id: 'bd1b983085187c0a',
                                },
                                {
                                    topic: 'Space - Expand/collapse nodes',
                                    id: 'bd1bb2ac4bbab458',
                                },
                                {
                                    topic: 'c - Cycle node status: (none) → In Progress → Completed → (none)',
                                    id: 'bd1bb2ac4bbab460',
                                    children: [
                                        {
                                            topic: 'In Progress nodes show ⟳ in orange',
                                            id: 'bd1bb2ac4bbab461',
                                        },
                                        {
                                            topic: 'Completed nodes show ✓ with strikethrough text',
                                            id: 'bd1bb2ac4bbab462',
                                        },
                                        {
                                            topic: 'Right-click a node to set status directly from the context menu',
                                            id: 'bd1bb2ac4bbab463',
                                        },
                                        {
                                            topic: 'Status is saved automatically with the diagram',
                                            id: 'bd1bb2ac4bbab464',
                                        },
                                    ],
                                },
                            ],
                        },
                    ],
                    expanded: true,
                },
                theme: themeManager.getTheme(DARK_THEME.name),
                direction: 2
            };

            mind = new MindElixir(options);
            mind.init(data);

            // Apply any import that arrived before mind was ready
            if (pendingImport !== null) {
                window.importData(pendingImport);
                pendingImport = null;
            }

            scheduleApplyAllStatuses();

            // Intercept direction-change methods so autosave is triggered when the
            // user switches between left tree, right tree, and flower (side) views.
            ['initLeft', 'initRight', 'initSide'].forEach(method => {
                const original = mind[method].bind(mind);
                mind[method] = function() {
                    original();
                    vscode.postMessage({ action: 'mindMapOperation', operationName: 'changeDirection' });
                };
            });

            // Helper function to update node visual status
            function updateNodeStatus(nodeObj) {
                if (!nodeObj || !nodeObj.id) return;
                const nodeElement = MindElixir.E(nodeObj.id);
                if (!nodeElement) return;

                const status = nodeObj.data?.status || null;
                const domEl = nodeElement.getEl?.() || nodeElement;
                if (!domEl) return;

                const topicEl = (() => {
                    if (domEl.tagName === 'ME-TPC') return domEl;
                    const byQuery = domEl.querySelector?.('me-tpc');
                    if (byQuery) return byQuery;
                    const byTag = domEl.getElementsByTagName?.('me-tpc')?.[0];
                    if (byTag) return byTag;
                    return domEl;
                })();

                if (!topicEl) return;

                if (!status) {
                    topicEl.removeAttribute('data-status');
                    return;
                }

                topicEl.setAttribute('data-status', status);
            }

            function applyAllStatuses() {
                const root = mind?.nodeData;
                if (!root) return;
                const stack = [root];
                while (stack.length > 0) {
                    const node = stack.pop();
                    if (!node) continue;
                    updateNodeStatus(node);
                    if (Array.isArray(node.children)) {
                        for (const child of node.children) {
                            stack.push(child);
                        }
                    }
                }
                // linkDiv is called by MindElixir itself after layout; we must not call it here
                // as that would create an infinite loop via the linkDiv bus listener
            }

            function scheduleApplyAllStatuses() {
                if (!mind) return;
                if (scheduleRafHandle !== null) cancelAnimationFrame(scheduleRafHandle);
                if (scheduleTimerHandle !== null) clearTimeout(scheduleTimerHandle);
                scheduleRafHandle = requestAnimationFrame(() => { applyAllStatuses(); scheduleRafHandle = null; });
                scheduleTimerHandle = setTimeout(() => { applyAllStatuses(); scheduleTimerHandle = null; }, 50);
            }

            mind.bus.addListener('selectNodes', nodes => {
                const node = nodes.at(-1);
                if (!node) return;
                lastSelectedNode = node;
                vscode.postMessage({
                    action: 'nodeSelected',
                    nodeId: node.id,
                    nodeTopic: node.topic,
                    nodeData: node.data,
                });
                scheduleApplyAllStatuses();
            });

            mind.bus.addListener('selectNewNode', () => {
                // Mirror the same focus behavior for newly created nodes.
                mind.map?.focus();
            });

            // Debounced linkDiv listener: MindElixir fires linkDiv after every layout pass
            // (including multiple passes after refresh/changeTheme). Wait for 50ms of silence
            // before applying statuses so we always run after the final DOM state.
            mind.bus.addListener('linkDiv', () => {
                clearTimeout(linkDivDebounceTimer);
                linkDivDebounceTimer = setTimeout(applyAllStatuses, 50);
            });

            mind.bus.addListener('operation', operation => {
                vscode.postMessage({
                    action: 'mindMapOperation',
                    operationName: operation.name,
                });
                scheduleApplyAllStatuses();
            });

            document.addEventListener('click', (e) => {
                if (e.ctrlKey && e.target.tagName === 'ME-TPC') {
                    const currentNodeObj = mind.currentNode?.nodeObj
                    if (currentNodeObj) {
                        vscode.postMessage({
                            action: 'nodeNavigate',
                            nodeId: currentNodeObj.id,
                            nodeTopic: currentNodeObj.topic,
                            nodeData: currentNodeObj.data,
                        });
                    }
                }
                else if ((e.key === 'c' || e.key === 'C') && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
                    e.preventDefault();
                    const currentNode = mind.currentNode?.nodeObj;
                    if (!currentNode) return;

                    currentNode.data = currentNode.data || {};

                    // Cycle through status: not-started -> in-progress -> completed -> not-started
                    const statuses = ['not-started', 'in-progress', 'completed'];
                    const currentStatus = currentNode.data.status || 'not-started';
                    const currentIndex = statuses.indexOf(currentStatus);
                    const nextIndex = (currentIndex + 1) % statuses.length;
                    currentNode.data.status = statuses[nextIndex];

                    updateNodeStatus(currentNode);
                }
            });

            document.addEventListener('keydown', function(e) {
                if (e.key === ' ' || e.key === 'Spacebar') {
                    e.preventDefault();
                    const targetNodeId = mind.currentNode?.nodeObj?.id
                    if (!targetNodeId) return;
                    const targetNode = MindElixir.E(targetNodeId);
                    if (targetNode) mind.expandNode(targetNode);
                }
                else if ((e.ctrlKey || e.metaKey) && e.code === 'KeyC') {
                    const currentNodeObj = mind.currentNode?.nodeObj
                    if (currentNodeObj) {
                        vscode.postMessage({
                            action: 'nodeCopy',
                            nodeId: currentNodeObj.id,
                            nodeTopic: currentNodeObj.topic,
                            nodeData: currentNodeObj.data,
                        });
                    }
                }
                else if ((e.key === 'c' || e.key === 'C') && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
                    // Skip if MindElixir's inline editor is open
                    if (document.getElementById('input-box')) return;
                    e.preventDefault();
                    const currentNode = mind.currentNode?.nodeObj;
                    if (!currentNode) return;
                    currentNode.data = currentNode.data || {};

                    // Cycle: (none) -> in-progress -> completed -> (none)
                    const statuses = [null, 'in-progress', 'completed'];
                    const currentStatus = currentNode.data.status || null;
                    const currentIndex = statuses.indexOf(currentStatus);
                    const next = statuses[(currentIndex + 1) % statuses.length];
                    if (next === null) {
                        delete currentNode.data.status;
                    } else {
                        currentNode.data.status = next;
                    }

                    // Update visual appearance
                    updateNodeStatus(currentNode);

                    // Trigger autosave
                    vscode.postMessage({ action: 'mindMapOperation', operationName: 'updateNodeStatus' });
                }
            });

            vscode.postMessage({ action: 'initMindMap' });
        }

        window.addChildNode = function(topic = 'New Child Node', codeInfoObject) {
            if (!mind) {
                console.error('Mind map not initialized');
                return { success: false, error: 'Mind map not initialized' };
            }
            if (topic.startsWith('"') && topic.endsWith('"')) {
                topic = topic.substring(1, topic.length - 1);
            }
            const { fileName, filePath, topLine } = codeInfoObject;
            const codeInfo = { fileName, filePath, topLine };
            const childData = {
                id: 'child_' + Date.now(),
                topic: topic,
                children: [],
                data: codeInfo, 
                tags: [codeInfo.fileName]
            };
            try {
                const targetNodeId = mind.currentNode?.nodeObj?.id || lastSelectedNode?.id || 'me-root';
                const targetNode = MindElixir.E(targetNodeId);
                if (!targetNode) targetNode = MindElixir.E('me-root');
                if (!targetNode) return { success: false, error: 'Target node not found' };
                mind.addChild(targetNode, childData);
                mind.selectNode(MindElixir.E(childData.id));
                return { 
                    success: true, 
                    nodeId: childData.id,
                    parentId: targetNodeId
                };
            } catch (e) {
                console.error('Error adding child node:', e);
                return { success: false, error: e.message };
            }
        };

        window.exportData = function() {
            if (!mind) return { success: false, error: 'Mind map not initialized' };
            try {
                return JSON.stringify(JSON.parse(mind.getDataString()), null, 2);
            } catch (e) {
                console.error('Error exporting data:', e);
                return { success: false, error: e.message };
            }
        };

        function getThemeName(mindElixirData) {
            try {
                // First, check if the input is valid
                if (!mindElixirData || typeof mindElixirData !== 'object') {
                    return '';
                }

                // Safely navigate through the nested structure
                const theme = mindElixirData.theme || 
                            (mindElixirData.nodeData && mindElixirData.nodeData.theme);

                // Check if theme exists and has a name property
                if (theme && typeof theme === 'object' && theme.name) {
                    return String(theme.name);
                }

                return '';
            } catch (error) {
                // Catch any unexpected errors and return empty string
                return '';
            }
        };

        window.importData = function(mindDataString = '') {

            if (!mind) return { success: false, error: 'Mind map not initialized' };
            if (mindDataString == '') return { success: false, error: 'No mind map data' };

            try {

                if (mindDataString.startsWith('"') && mindDataString.endsWith('"')) {
                    mindDataString = mindDataString.substring(1, mindDataString.length - 1);
                }

                const mindData = JSON.parse(mindDataString);

                // Migrate v3/v4 linkData to v5 arrows format
                if (mindData.linkData && !mindData.arrows) {
                    mindData.arrows = Object.values(mindData.linkData);
                    delete mindData.linkData;
                }

                // mind.refresh() does not restore direction (unlike mind.init()),
                // so apply it manually before calling refresh so layout() picks it up.
                if (typeof mindData.direction === 'number') {
                    mind.direction = mindData.direction;
                }

                mind.refresh(mindData);
                mind.clearHistory();
                mind.clearHistory();

                const dataThemeName = getThemeName(mindData);
                if (dataThemeName != '' && themeManager.contains(dataThemeName) && dataThemeName != mind.theme?.name) {
                    mind.changeTheme(themeManager.getTheme(dataThemeName));
                }
                // Statuses are applied via the debounced linkDiv bus listener
                // which fires after MindElixir's layout settles.

                return { success: true, error: '' };

            } catch (e) {
                console.error('Error importing data:', e);
                return { success: false, error: e.message };
            }
        };

        window.toggleColorScheme = function() {

            if (!mind) return { success: false, error: 'Mind map not initialized' };

            try {
                const availableThemeKeys = themeManager.getAvailableThemes();
                const currentThemeName = mind.theme?.name;
                const themeKeyToApply = availableThemeKeys.find(key => 
                    themeManager.getTheme(key)?.name !== currentThemeName
                );
                if (themeKeyToApply) {
                    const themeToApply = themeManager.getTheme(themeKeyToApply);
                    mind.changeTheme(themeToApply);
                    return { success: true, error: '' };
                }
                return { success: false, error: 'No alternative theme found' };
            } catch (e) {
                console.error('Error toggling the color scheme:', e);
                return { success: false, error: e.message };
            }

        };

        // Helper function to set up UI and initialize mind map
        function setupUI() {
            // Open Dev Tools button
            const devBtn = document.getElementById('openDevToolsBtn');
            if (devBtn) {
                devBtn.addEventListener('click', () => {
                    vscode.postMessage({ action: 'openDevTools' });
                });
            }

            // Add Code Node button
            const addCodeBtn = document.getElementById('addCodeNodeBtn');
            if (addCodeBtn) {
                addCodeBtn.addEventListener('click', () => {
                    vscode.postMessage({ action: 'addCodeToNode' });
                });
            }

            // Go To Code button
            const goToCodeBtn = document.getElementById('goToCodeBtn');
            if (goToCodeBtn) {
                goToCodeBtn.addEventListener('click', () => {
                    vscode.postMessage({ action: 'goToCode' });
                });
            }

            // New Mind Map button
            const newMindMapBtn = document.getElementById('newMindMapBtn');
            if (newMindMapBtn) {
                newMindMapBtn.addEventListener('click', () => {
                    vscode.postMessage({ action: 'newMindMap' });
                });
            }

            // Save Mind Map button
            const saveMindMapBtn = document.getElementById('saveMindMapBtn');
            if (saveMindMapBtn) {
                saveMindMapBtn.addEventListener('click', () => {
                    vscode.postMessage({ action: 'saveMindMap' });
                });
            }

            // Load Mind Map button
            const loadMindMapBtn = document.getElementById('loadMindMapBtn');
            if (loadMindMapBtn) {
                loadMindMapBtn.addEventListener('click', () => {
                    vscode.postMessage({ action: 'loadMindMap' });
                });
            }

            // Toggle Color Scheme button
            const toggleColorSchemeBtn = document.getElementById('toggleColorSchemeBtn');
            if (toggleColorSchemeBtn) {
                toggleColorSchemeBtn.addEventListener('click', () => {
                    vscode.postMessage({ action: 'toggleColorScheme' });
                });
            }

            initMindMap();
        }

        // Initialize when DOM is ready - handle both early and late execution
        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', setupUI);
        } else {
            setupUI();
        }

        // Handle messages from the extension
        window.addEventListener('message', event => {
            const message = event.data;
            switch (message.action) {
                case 'addChildNode':
                    if (mind) {
                        window.addChildNode(message.code, message.nodeData);
                    }
                    break;
                case 'enableAddCodeButton':
                    const addCodeBtn = document.getElementById('addCodeNodeBtn');
                    if (addCodeBtn) {
                        addCodeBtn.disabled = false;
                    }
                    break;
                case 'disableAddCodeButton':
                    const addCodeBtn2 = document.getElementById('addCodeNodeBtn');
                    if (addCodeBtn2) {
                        addCodeBtn2.disabled = true;
                    }
                    break;
                case 'enableGoToCode':
                    const goToCodeBtn = document.getElementById('goToCodeBtn');
                    if (goToCodeBtn) {
                        goToCodeBtn.disabled = false;
                    }
                    break;
                case 'disableGoToCode':
                    const goToCodeBtn2 = document.getElementById('goToCodeBtn');
                    if (goToCodeBtn2) {
                        goToCodeBtn2.disabled = true;
                    }
                    break;
                case 'exportMindMapData':
                    if (mind) {
                        vscode.postMessage({
                            action: 'exportedMindMapData',
                            data: window.exportData()
                        });
                    }
                    break;
                case 'importMindMapData':
                    if (mind) {
                        window.importData(message.data);
                    } else {
                        pendingImport = message.data; // mind not ready yet; apply after init
                    }
                    break;
                case 'resetMindMap':
                    if (mind) {
                        mind.refresh(data);
                        mind.clearHistory();
                    }
                    break;
                case 'toggleColorScheme':
                    if (mind) {
                        window.toggleColorScheme();
                    }
                    break;
            }
        });
    </script>
</body>
</html>`;
    }

    public addCodeToNode(code: string, nodeData: { fileName: string; filePath: string; topLine: number }) {
        this._panel.webview.postMessage({ 
            action: 'addChildNode',
            code: code,
            nodeData: nodeData
        });

        // Create a status bar item
        this.ShowStatusBarNotification();

    }

    private ShowStatusBarNotification() {
        const statusBarItem = vscode.window.createStatusBarItem(
            vscode.StatusBarAlignment.Right,
            100 // Priority (higher = more to the left)
        );

        // Show success message
        statusBarItem.text = "Code node added";
        statusBarItem.tooltip = "Code node added to Code Mind Map";
        statusBarItem.backgroundColor = new vscode.ThemeColor('statusBarItem.successBackground');
        statusBarItem.show();

        // Hide after delay
        setTimeout(() => {
            statusBarItem.dispose();
        }, 1500);
    }
} 