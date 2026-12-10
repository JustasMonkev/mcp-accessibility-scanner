import { vi } from 'vitest';
import {
  analyzeScreenReader,
  type ElementFacts,
  type Rect,
  type ScreenReaderNode,
} from '../../../../src/tools/audits/auditScreenReader.js';

export function node(overrides: Partial<ScreenReaderNode>): ScreenReaderNode {
  return {
    role: 'generic',
    name: null,
    level: null,
    ref: 'e1',
    depth: 0,
    parent: null,
    tagName: 'div',
    selector: 'div',
    visibleText: null,
    href: null,
    accessibleName: null,
    nameMeasured: true,
    rect: null,
    direction: 'ltr',
    positionFixed: false,
    floating: false,
    ariaHidden: false,
    childCount: 0,
    ...overrides,
  };
}

export function rect(x: number, y: number, width = 100, height = 20): Rect {
  return { x, y, width, height };
}

export function analyze(nodes: ScreenReaderNode[], maxFindingsPerCheck = 20) {
  return analyzeScreenReader(nodes, { checkNames: true, checkReadingOrder: true, maxFindingsPerCheck });
}

export const baseFacts: ElementFacts = {
  tagName: 'div',
  selector: 'div',
  visibleText: null,
  href: null,
  accessibleName: null,
  nameMeasured: false,
  rect: null,
  direction: 'ltr',
  positionFixed: false,
  floating: false,
  ariaHidden: false,
};

export function snapshotOf(entries: { role: string; ref: string }[]): string {
  return ['- generic:', ...entries.map(entry => `  - ${entry.role} [ref=${entry.ref}]`)].join('\n');
}

/**
 * A fake page whose refs and frames answer after the delays the options give.
 * Those delays, and the measurement's own deadlines, run on Vitest's fake
 * clock: creating a harness installs it, so the test decides how much time
 * passes (`vi.advanceTimersByTimeAsync`, `vi.runAllTimersAsync`), and a file
 * that uses the harness restores the real clock after each test.
 */
export function createToolHarness(options: {
  snapshot: string;
  factsFor?: (ref: string, nameMeasured: boolean) => Partial<ElementFacts>;
  staleRefs?: (ref: string) => boolean;
  staleDelayMs?: number;
  /**
   * What the frame does with the axe installation: accept, reject, or never
   * answer within its budget. 'hang' alone is a busy frame that answers the
   * evaluations after it; with `frozen` the frame answers nothing at all.
   */
  installAxe?: 'accept' | 'reject' | 'hang';
  installAxeDelayFor?: (frameIndex: number) => number;
  frozen?: boolean;
  /** Give every fake frame the child-frame timeout instead of modeling frame 0 as the main frame. */
  childFrames?: boolean;
  frameCount?: number;
  frameReadDelayMs?: number;
  frameReadDelayFor?: (frameIndex: number) => number;
  ownerFrameDelayMs?: number;
}) {
  vi.useFakeTimers();
  /** Lets `ms` of fake time pass; without a delay, only yields to other work. */
  const elapse = async (ms: number | undefined) => {
    if (ms)
      await new Promise(resolve => setTimeout(resolve, ms));
    else
      await Promise.resolve();
  };
  const concurrency = { current: 0, max: 0 };
  const frameConcurrency = { current: 0, max: 0 };
  const ownerFrames = { calls: 0, current: 0, max: 0 };
  const disposals = { count: 0 };
  const installs = { count: 0 };
  const frames: any[] = Array.from({ length: options.frameCount ?? 1 }, (_, frameIndex) => ({
    parentFrame: () => options.childFrames || frameIndex > 0 ? ({}) : null,
    evaluate: vi.fn(async (collect: unknown, input: { elements: { ref: string }[]; measureNames: boolean; measureNameMask?: boolean[] }) => {
      frameConcurrency.current++;
      try {
        frameConcurrency.max = Math.max(frameConcurrency.max, frameConcurrency.current);
        if (options.frozen)
          await new Promise(() => undefined);
        if (typeof collect !== 'string') {
          const delay = options.frameReadDelayFor?.(frameIndex) ?? options.frameReadDelayMs;
          if (delay)
            await elapse(delay);
          const measured = input.measureNames && installs.count > 0 && (options.installAxe ?? 'accept') === 'accept';
          return input.elements.map((handle, position) => {
            const nameMeasured = measured && (!input.measureNameMask || input.measureNameMask[position]);
            return { ...baseFacts, nameMeasured, ...options.factsFor?.(handle.ref, nameMeasured) };
          });
        }
        installs.count++;
        const installDelay = options.installAxeDelayFor?.(frameIndex);
        if (installDelay)
          await elapse(installDelay);
        if (options.installAxe === 'reject')
          throw new Error('Evaluation failed');
        if (options.installAxe === 'hang')
          await new Promise(() => undefined);
        return undefined;
      } finally {
        frameConcurrency.current--;
      }
    }),
  }));
  const frame = frames[0];
  const resolveRef = async (selector: string) => {
    const ref = selector.replace('aria-ref=', '');
    const stale = options.staleRefs?.(ref) ?? false;
    concurrency.current++;
    concurrency.max = Math.max(concurrency.max, concurrency.current);
    await elapse(stale ? options.staleDelayMs : 0);
    concurrency.current--;
    const frameIndexMatch = /^(?:f(\d+))?e\d+$/.exec(ref);
    const frameIndex = frameIndexMatch ? Number(frameIndexMatch[1] ?? 0) : Number(ref.replace(/\D/g, '')) % frames.length;
    const owner = frames[frameIndex];
    return stale ? null : {
      ref,
      ownerFrame: async () => {
        ownerFrames.calls++;
        ownerFrames.current++;
        frameConcurrency.current++;
        try {
          ownerFrames.max = Math.max(ownerFrames.max, ownerFrames.current);
          frameConcurrency.max = Math.max(frameConcurrency.max, frameConcurrency.current);
          if (options.ownerFrameDelayMs)
            await elapse(options.ownerFrameDelayMs);
          return owner;
        } finally {
          ownerFrames.current--;
          frameConcurrency.current--;
        }
      },
      dispose: async () => { disposals.count++; },
    };
  };
  const page: any = {
    ariaSnapshot: vi.fn(async () => options.snapshot),
    frames: vi.fn(() => frames),
    mainFrame: vi.fn(() => frame),
    url: vi.fn(() => 'https://example.com/'),
    $: vi.fn(resolveRef),
    locator: vi.fn((selector: string) => ({
      elementHandle: () => resolveRef(selector),
    })),
  };
  const outputFile = vi.fn(async (name: string) => `/tmp/${name}`);
  const tab: any = {
    modalStates: () => [],
    page,
    context: { outputFile },
  };
  const context: any = { currentTabOrDie: () => tab, config: {} };
  return { context, concurrency, frameConcurrency, ownerFrames, disposals, installs, frame, frames, outputFile };
}
