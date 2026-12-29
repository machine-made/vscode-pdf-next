import * as vscode from 'vscode';
import { PdfPreview } from './pdfPreview';
import { printPdf, printPdfDirect } from './print';
import type { ViewerEvent } from './webviewContract';

export type RecordedViewerEvent = ViewerEvent & { receivedAt: number };

const MAX_RECENT_VIEWER_EVENTS = 64;

export class PdfCustomProvider implements vscode.CustomReadonlyEditorProvider {
  public static readonly viewType = 'pdf-preview-next.preview';

  private activePreview: PdfPreview | undefined;
  private activePanel: vscode.WebviewPanel | undefined;
  private readonly lastViewerEventByResource = new Map<
    string,
    RecordedViewerEvent
  >();
  private readonly viewerEventEmitter =
    new vscode.EventEmitter<RecordedViewerEvent>();
  private readonly log: vscode.OutputChannel;

  constructor(
    private readonly extensionRoot: vscode.Uri,
    private readonly workspaceState: vscode.Memento,
    // The integration tests read pageInk from viewer-ready to check that a
    // page shows its content.
    private readonly reportPageInk = false,
  ) {
    this.log = vscode.window.createOutputChannel('vscode-pdf Next');
  }

  public openCustomDocument(uri: vscode.Uri): vscode.CustomDocument {
    return { uri, dispose: (): void => {} };
  }

  public async resolveCustomEditor(
    document: vscode.CustomDocument,
    webviewEditor: vscode.WebviewPanel,
  ): Promise<void> {
    const preview = new PdfPreview(
      this.extensionRoot,
      document.uri,
      webviewEditor,
      this.workspaceState,
      (event) => {
        this.recordViewerEvent(event);
      },
      (line) => {
        this.log.appendLine(line);
      },
      this.reportPageInk,
    );
    const updateActivePreview = (): void => {
      if (webviewEditor.active) {
        this.activePreview = preview;
        this.activePanel = webviewEditor;
      }
      this.updatePreviewVisibleContext();
    };

    updateActivePreview();
    const viewStateSubscription =
      webviewEditor.onDidChangeViewState(updateActivePreview);
    webviewEditor.onDidDispose(() => {
      viewStateSubscription.dispose();
      if (this.activePreview === preview) {
        this.activePreview = undefined;
        this.activePanel = undefined;
      }
      this.updatePreviewVisibleContext();
      preview.dispose();
    });
  }

  public async openSourceForActivePreview(): Promise<void> {
    await this.withActivePreview((preview) => preview.openSource());
  }

  public async refreshActivePreview(): Promise<void> {
    await this.withActivePreview((preview) => preview.refresh());
  }

  public async printActivePreview(): Promise<void> {
    await this.withActivePreview((preview) => printPdf(preview.resourceUri));
  }

  public async printDirectActivePreview(): Promise<void> {
    await this.withActivePreview((preview) =>
      printPdfDirect(preview.resourceUri),
    );
  }

  public async clearPageModeForActivePreview(): Promise<void> {
    await this.withActivePreview((preview) => preview.clearPageMode());
  }

  public async toggleOutlineForActivePreview(): Promise<void> {
    await this.withActivePreview((preview) => preview.toggleOutline());
  }

  public async resetViewStateForActivePreview(): Promise<void> {
    await this.withActivePreview(async (preview) => {
      await preview.resetViewState();
      await vscode.window.showInformationMessage(
        'Reset view state for the current PDF.',
      );
    });
  }

  public waitForViewerEvent(
    resource: string,
    timeoutMs = 15000,
    afterReceivedAt = 0,
  ): Promise<RecordedViewerEvent> {
    const lastEvent = this.lastViewerEventByResource.get(resource);
    if (lastEvent && lastEvent.receivedAt > afterReceivedAt) {
      return Promise.resolve(lastEvent);
    }

    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        subscription.dispose();
        reject(
          new Error(`Timed out waiting for PDF preview event: ${resource}`),
        );
      }, timeoutMs);

      const subscription = this.viewerEventEmitter.event((event) => {
        if (
          event.resource !== resource ||
          event.receivedAt <= afterReceivedAt
        ) {
          return;
        }

        clearTimeout(timeout);
        subscription.dispose();
        resolve(event);
      });
    });
  }

  // Commands go to the last focused preview, which stays on screen while the
  // user types in a LaTeX file beside it. This key lets a keybinding and the
  // Command Palette offer Toggle Outline in that case, not only while the
  // preview itself has focus.
  private updatePreviewVisibleContext(): void {
    void vscode.commands.executeCommand(
      'setContext',
      'pdf-preview-next.previewVisible',
      this.activePanel?.visible === true,
    );
  }

  private async withActivePreview(
    fn: (preview: PdfPreview) => Promise<void> | void,
  ): Promise<void> {
    if (!this.activePreview) {
      await vscode.window.showInformationMessage(
        'Open a PDF Preview Next tab first.',
      );
      return;
    }

    await fn(this.activePreview);
  }

  private recordViewerEvent(event: ViewerEvent): void {
    // performance.now() only moves forward. The wall clock can step back, for
    // example when WSL2 resynchronises time, and a test that waits for an
    // event after a given time then ignores the event it waits for.
    const recorded = { ...event, receivedAt: performance.now() };
    if (
      !this.lastViewerEventByResource.has(event.resource) &&
      this.lastViewerEventByResource.size >= MAX_RECENT_VIEWER_EVENTS
    ) {
      const oldestResource = this.lastViewerEventByResource.keys().next().value;
      if (oldestResource !== undefined) {
        this.lastViewerEventByResource.delete(oldestResource);
      }
    }
    this.lastViewerEventByResource.set(event.resource, recorded);
    if (event.type === 'viewer-error') {
      this.log.appendLine(`[error] ${event.resource}: ${event.message}`);
    } else {
      this.log.appendLine(
        `[ready] ${event.resource}: ${event.pagesCount} page(s), worker=${event.workerType}, fetch=${event.fetchMs}ms, total=${event.durationMs}ms`,
      );
    }
    this.viewerEventEmitter.fire(recorded);
  }
}
