import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openViewer } from './webview_harness.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const SOURCE_PAGE = 6;
const SOURCE_TOP_PX = 180;
const SOURCE_LEFT_PX = 37;
const TARGET_INDEX = 11;
const TARGET_PAGE = TARGET_INDEX + 1;
const TOLERANCE_PX = 2;
const THIRD_INDEX = 23;
const THIRD_PAGE = THIRD_INDEX + 1;
const inject = process.env.HISTORY_INJECT ?? '';
assert(
  inject === '' || inject === 'drop',
  'HISTORY_INJECT must be unset or "drop"',
);

// The 40-page perf PDF has no outline or link annotation to click, and
// those clicks are the only paths that push a view onto the history.
// Expose the app, then drive the same link-service call an outline
// click makes. The navigation code itself is unchanged.
function exposeApp(source) {
  const needle = 'const app = new PdfPreviewApp();';
  assert.equal(
    source.split(needle).length - 1,
    1,
    'App creation must match once',
  );
  return source.replace(needle, `${needle} globalThis.historyProbeApp = app;`);
}

// Broken variant for the self-check: clear the history on every load,
// including a reload of the same file.
function dropHistoryOnLoad(source) {
  const needle = 'if (this.historyDocumentPath !== documentPath) {';
  assert.equal(
    source.split(needle).length - 1,
    1,
    'History path check must match once',
  );
  return source.replace(needle, 'if (true) {');
}

function mainSourceFor(drop) {
  return (source) => {
    const exposed = exposeApp(source);
    return drop ? dropHistoryOnLoad(exposed) : exposed;
  };
}

async function runChecks(drop) {
  const viewer = await openViewer({
    pdf: resolve(root, '.work/perf/perf-40pages.pdf'),
    viewport: { width: 1200, height: 800 },
    screen: { width: 1920, height: 1080 },
    deviceScaleFactor: 1,
    mainSource: mainSourceFor(drop),
  });
  const { page, events } = viewer;
  const checks = {};
  const lines = [];
  const record = (name, passed, detail) => {
    checks[name] = passed;
    lines.push(`${name}: ${detail} ${passed ? 'PASS' : 'FAIL'}`);
  };
  const state = () =>
    page.evaluate(() => {
      const app = globalThis.historyProbeApp;
      if (!app?.pdfDocument) {
        return null;
      }
      return {
        ...app.currentPosition(),
        backDisabled: app.elements.historyBack.disabled,
        forwardDisabled: app.elements.historyForward.disabled,
        suspended: app.viewStatePersistenceSuspended,
      };
    });
  const waitReady = async (count) => {
    const deadline = Date.now() + 60_000;
    while (
      count > events.filter((event) => event.type === 'viewer-ready').length
    ) {
      assert.equal(viewer.errors.length, 0, viewer.errors.join('; '));
      assert(!(Date.now() > deadline), 'viewer-ready timeout');
      await page.waitForTimeout(25);
    }
  };
  const waitStable = async () => {
    const deadline = Date.now() + 15_000;
    let previous;
    let stableCount = 0;
    let last = null;
    while (!(Date.now() > deadline)) {
      try {
        last = await state();
      } catch {
        last = null;
      }
      if (last && !last.suspended) {
        const key = `${last.page}:${last.top}:${last.left}`;
        stableCount = key === previous ? stableCount + 1 : 0;
        previous = key;
        if (stableCount === 2) {
          return last;
        }
      } else {
        previous = null;
        stableCount = 0;
      }
      await page.waitForTimeout(25);
    }
    throw new Error(`View did not settle: ${JSON.stringify(last)}`);
  };
  const within = (actual, expected) =>
    !(Math.abs(actual - expected) > TOLERANCE_PX);
  const atPosition = (actual, expected) =>
    actual.page === expected.page &&
    within(actual.top, expected.top) &&
    within(actual.left, expected.left);
  const offsetError = (actual, expected) =>
    Math.round(Math.abs(actual.top - expected.top));
  const go = async (selector, disabledKey) => {
    const before = await state();
    if (before[disabledKey]) {
      return { measured: before, clicked: false };
    }
    await page.locator(selector).click();
    return { measured: await waitStable(), clicked: true };
  };
  try {
    await waitReady(1);
    await page.evaluate(
      ({ page: sourcePage, top, left }) => {
        const app = globalThis.historyProbeApp;
        app.pdfViewer.currentScaleValue = '2';
        app.pdfViewer.currentPageNumber = sourcePage;
        const pageView = app.pdfViewer.getPageView(sourcePage - 1);
        app.elements.container.scrollTop = pageView.div.offsetTop + top;
        app.elements.container.scrollLeft = left;
      },
      { page: SOURCE_PAGE, top: SOURCE_TOP_PX, left: SOURCE_LEFT_PX },
    );
    let source = await waitStable();
    if (source.page !== SOURCE_PAGE || !within(source.top, SOURCE_TOP_PX)) {
      await page.evaluate((delta) => {
        globalThis.historyProbeApp.elements.container.scrollTop += delta;
      }, SOURCE_TOP_PX - source.top);
      source = await waitStable();
    }
    assert.equal(source.page, SOURCE_PAGE, 'Setup must reach page 6');
    assert(within(source.top, SOURCE_TOP_PX), 'Setup top must be 180px');
    await page.evaluate(async (index) => {
      await globalThis.historyProbeApp.linkService.goToDestination([
        index,
        { name: 'XYZ' },
        0,
        600,
        null,
      ]);
    }, TARGET_INDEX);
    const target = await waitStable();
    assert.equal(target.page, TARGET_PAGE, 'Jump must reach page 12');
    const backBefore = await go('#historyBack', 'backDisabled');
    record(
      'back-before-reload',
      backBefore.clicked && atPosition(backBefore.measured, source),
      `page=${backBefore.measured.page} offsetError=${offsetError(backBefore.measured, source)}px`,
    );
    const forwardBefore = await go('#historyForward', 'forwardDisabled');
    record(
      'forward-before-reload',
      forwardBefore.clicked && atPosition(forwardBefore.measured, target),
      `page=${forwardBefore.measured.page} offsetError=${offsetError(forwardBefore.measured, target)}px`,
    );
    // Seed a third position so that, before the reload, both history stacks
    // hold entries that pre-date the reload: Back holds page 6 and Forward
    // holds the third page.
    await page.evaluate(async (index) => {
      await globalThis.historyProbeApp.linkService.goToDestination([
        index,
        { name: 'XYZ' },
        0,
        300,
        null,
      ]);
    }, THIRD_INDEX);
    const third = await waitStable();
    assert.equal(third.page, THIRD_PAGE, 'Third jump must reach page 24');
    const backToTarget = await go('#historyBack', 'backDisabled');
    assert.equal(
      backToTarget.measured.page,
      TARGET_PAGE,
      'Seed back must return to page 12',
    );
    const armed = await state();
    record(
      'both-stacks-pending',
      armed.page === TARGET_PAGE &&
        !armed.backDisabled &&
        !armed.forwardDisabled,
      `page=${armed.page} backDisabled=${armed.backDisabled} forwardDisabled=${armed.forwardDisabled}`,
    );
    // Reload while both stacks hold entries that pre-date the reload.
    const readyCount = events.filter(
      (event) => event.type === 'viewer-ready',
    ).length;
    await viewer.hostSend({ type: 'reload' });
    await waitReady(readyCount + 1);
    await waitStable();
    // Forward restores the third page from its pre-reload entry without an
    // intervening Back: a reload that clears only Forward history fails here.
    const forwardAfter = await go('#historyForward', 'forwardDisabled');
    record(
      'forward-after-reload',
      forwardAfter.clicked && atPosition(forwardAfter.measured, third),
      `page=${forwardAfter.measured.page} offsetError=${offsetError(forwardAfter.measured, third)}px`,
    );
    // Exhaust the Forward entry the previous check pushed onto Back, then
    // Back restores page 6 from its pre-reload entry: a reload that clears
    // only Back history fails here.
    const backToTargetAfter = await go('#historyBack', 'backDisabled');
    record(
      'back-to-target-after-reload',
      backToTargetAfter.clicked &&
        atPosition(backToTargetAfter.measured, target),
      `page=${backToTargetAfter.measured.page} offsetError=${offsetError(backToTargetAfter.measured, target)}px`,
    );
    const backAfter = await go('#historyBack', 'backDisabled');
    record(
      'back-after-reload',
      backAfter.clicked && atPosition(backAfter.measured, source),
      `page=${backAfter.measured.page} offsetError=${offsetError(backAfter.measured, source)}px`,
    );
    // Re-arm both stacks before the document switch: Forward to page 12
    // leaves Back holding page 6 and Forward holding the third page, so the
    // disabled-button check below is not vacuous.
    const rearmed = await go('#historyForward', 'forwardDisabled');
    record(
      'both-stacks-pending-before-switch',
      rearmed.measured.page === TARGET_PAGE &&
        !rearmed.measured.backDisabled &&
        !rearmed.measured.forwardDisabled,
      `page=${rearmed.measured.page} backDisabled=${rearmed.measured.backDisabled} forwardDisabled=${rearmed.measured.forwardDisabled}`,
    );
    // A new document arrives with a new config path in a new webview.
    // Changing the path the loaded config carries and reloading is the
    // in-page form of that, and exercises the clear in loadDocument.
    // loadDocument can resolve after a failed read while keeping the
    // previous document, so require a fresh viewer-ready as proof of load.
    const readyBefore = events.filter(
      (event) => event.type === 'viewer-ready',
    ).length;
    await page.evaluate(async () => {
      const app = globalThis.historyProbeApp;
      app.config.path += '?different-document=1';
      await app.loadDocument({ restoreView: true });
    });
    await waitReady(readyBefore + 1);
    const other = await waitStable();
    record(
      'another-document',
      other.backDisabled && other.forwardDisabled,
      `backDisabled=${other.backDisabled} forwardDisabled=${other.forwardDisabled}`,
    );
    record(
      'page-errors',
      viewer.errors.length === 0,
      `count=${viewer.errors.length}`,
    );
  } finally {
    await viewer.close();
  }
  const failures = Object.values(checks).filter((passed) => !passed).length;
  return { checks, lines, failures };
}
const startedAt = Date.now();
const real = await runChecks(inject === 'drop');
for (const line of real.lines) {
  console.log(line);
}
let failures = real.failures;
if (inject === 'drop') {
  console.log(
    'self-check: skipped; HISTORY_INJECT=drop served the broken main above',
  );
} else {
  const self = await runChecks(true);
  for (const line of self.lines) {
    console.log(`self-check ${line}`);
  }
  const failedAsExpected = !self.checks['back-after-reload'];
  console.log(
    `self-check back-after-reload on broken main: ${failedAsExpected ? 'failed as expected' : 'passed, so the check proves nothing'} ${failedAsExpected ? 'PASS' : 'FAIL'}`,
  );
  if (!failedAsExpected) {
    failures += 1;
  }
}
const elapsedSeconds = ((Date.now() - startedAt) / 1000).toFixed(1);
console.log(
  `test:history: ${failures === 0 ? 'PASS' : 'FAIL'} (${elapsedSeconds}s)`,
);
process.exitCode = failures === 0 ? 0 : 1;
