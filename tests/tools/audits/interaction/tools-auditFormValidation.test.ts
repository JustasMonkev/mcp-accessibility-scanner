/*
 * Copyright (c) MCP Accessibility Scanner contributors.
 * Licensed under the Apache License, Version 2.0.
 */

import fc from 'fast-check';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import type http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, assert, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { Dialog, Page } from 'playwright-core';
import tools from '@/tools/audits/interaction/auditFormValidation';
import { pageListenerCount } from '@tests/tools/audits/interaction/pageListenerCount';
import { Response } from '@/response';
import type { Context } from '@/browser/context';
import { makeTempDir, startHttpServer, useChromiumBrowser } from '@tests/helpers/fixtures';

declare global {
  interface Window {
    cancelAudit: () => void;
  }
}

const tool = tools[0];
const browser = useChromiumBrowser();
let sharedPage: Page | undefined;
let detachModalListeners: (() => void) | undefined;
let page: Page;
let context: Context;
const scenario = { interactionMode: 'direct', fields: [{ selector: '#email', value: 'secret-invalid-value' }], submitSelector: '#submit', expectedFeedback: [{ selector: '#error', kind: 'error' }], timeoutMs: 100 };
const withStatus = { ...scenario, expectedFeedback: [...scenario.expectedFeedback, { selector: '#status', kind: 'status' }] };
const statusOnly = { ...scenario, expectedFeedback: [{ selector: '#status', kind: 'status' }] };

afterAll(async () => {
  await sharedPage?.close();
  sharedPage = undefined;
});

afterEach(() => {
  detachModalListeners?.();
  detachModalListeners = undefined;
});

async function run(args: unknown = scenario, signal?: AbortSignal) {
  const params = tool.schema.inputSchema.parse(args);
  const response = new Response(context, tool.schema.name, params);
  await tool.handle(context, params, response, signal);
  const report = JSON.parse(await fs.readFile(fileURLToPath(response.resourceLinks()[0].uri), 'utf8'));
  expect(JSON.stringify(report)).not.toContain('secret-invalid-value');
  expect(JSON.stringify(response.serialize())).not.toContain('secret-invalid-value');
  return { report, response };
}

async function fixture(body: string, options: { fresh?: boolean } = {}) {
  const directory = await makeTempDir('form audit-');
  detachModalListeners?.();
  if (options.fresh) {
    page = await browser.newPage();
  } else {
    if (!sharedPage || sharedPage.isClosed())
      sharedPage = await browser.get().newPage();
    page = sharedPage;
  }
  const modalStates: { type: string }[] = [];
  const outputFile = async (name: string) => path.join(directory, name);
  const tab = Object.assign(new EventEmitter(), { page, modalStates: () => modalStates, context: { outputFile } });
  context = { currentTabOrDie: () => tab, takeDownloadErrors: (): string[] => [], config: {} } as Context;
  const setModalState = (type: string) => {
    const state = { type };
    modalStates.push(state);
    tab.emit('modalState', state);
  };
  const onDialog = () => setModalState('dialog');
  const onFileChooser = () => setModalState('fileChooser');
  tab.page.on('dialog', onDialog);
  tab.page.on('filechooser', onFileChooser);
  detachModalListeners = () => {
    tab.page.off('dialog', onDialog);
    tab.page.off('filechooser', onFileChooser);
  };
  await tab.page.setContent(body);
}

describe('audit_form_validation public tool', () => {
  it('property: status feedback requires changed exposed text in a retained live owner, not just a live attribute at submission', async () => {
    await fixture('');
    const stage = fc.constantFrom('polite', 'assertive', 'off', null);
    await fc.assert(fc.asyncProperty(stage, stage, fc.boolean(), fc.boolean(), fc.boolean(),
        async (before, after, replace, changed, hidden) => {
          await page.setContent('<form novalidate><input id="email" aria-invalid="true" aria-describedby="error">' +
            '<button id="submit">Submit</button><p id="error">Error</p></form><div id="owner"><p id="status">Ready</p></div>');
          await page.evaluate(({ before, after, replace, changed, hidden }) => {
            const owner = document.querySelector('#owner')!;
            if (before)
              owner.setAttribute('aria-live', before);
            document.querySelector('form')!.onsubmit = event => {
              event.preventDefault();
              const current = replace ? owner.cloneNode(true) as Element : owner;
              if (replace)
                owner.replaceWith(current);
              if (after)
                current.setAttribute('aria-live', after);
              else
                current.removeAttribute('aria-live');
              if (hidden)
                current.setAttribute('aria-hidden', 'true');
              if (changed)
                current.querySelector('#status')!.textContent = 'Rejected';
            };
          }, { before, after, replace, changed, hidden });
          const { report } = await run(withStatus);
          expect(report.outcome).toBe('completed');
          if (!hidden)
            expect(report.observed.feedback[1]).toMatchObject({ changed, exposed: true, baselineLive: replace || !after ? null : before, live: after });
          else
            expect(report.observed.feedback[1].exposed).toBe(false);
          const expectedIssue = replace || !changed || hidden || before === 'off' || before === null || after === 'off' || after === null;
          const statusFinding = report.findings.find((finding: { check: string }) => finding.check === 'status-not-programmatic');
          expect(Boolean(statusFinding)).toBe(expectedIssue);
          if (expectedIssue)
            expect(statusFinding.selector).toBe('#status');
        }), { numRuns: 12, examples: [
          ['polite', 'polite', true, true, false], ['off', 'polite', false, true, false],
          [null, 'polite', false, true, false], ['assertive', 'polite', false, true, false],
          ['polite', 'assertive', false, false, false],
        ] });
  });

  it('property: a native validation route requires a validating submit control belonging to the same form', async () => {
    await fixture('');
    await fc.assert(fc.asyncProperty(fc.constantFrom('image', 'submit', 'button'), fc.boolean(), fc.boolean(), fc.boolean(),
        async (type, otherForm, noValidate, submitNoValidate) => {
          await page.setContent('<form id="first" onsubmit="return false"><input id="email" required type="email"><p id="error"></p></form>' +
              '<form id="second" onsubmit="return false"></form><input id="submit" width="60" height="30" type="' + type + '">');
          await page.evaluate(({ otherForm, noValidate, submitNoValidate }) => {
            document.querySelector('form')!.noValidate = noValidate;
            const submit = document.querySelector<HTMLInputElement>('#submit')!;
            submit.setAttribute('form', otherForm ? 'second' : 'first');
            submit.formNoValidate = submitNoValidate;
            document.body.dataset.invalidEvents = '0';
            document.querySelector('#email')!.addEventListener('invalid', () => {
              document.body.dataset.invalidEvents = String(Number(document.body.dataset.invalidEvents) + 1);
            });
          }, { otherForm, noValidate, submitNoValidate });
          const { report } = await run();
          const native = type !== 'button' && !otherForm && !noValidate && !submitNoValidate;
          expect(report.observed.fields[0]).toMatchObject({ nativeInvalid: true, nativeValidationPossible: native });
          expect(await page.locator('body').getAttribute('data-invalid-events')).toBe(native ? '1' : '0');
        }), { numRuns: 10, examples: [['image', false, false, false], ['submit', true, false, false]] });
  });

  it('property: direct submission is allowed exactly once only when every requested value still matches after the last fill', async () => {
    await fixture('');
    const text = fc.string({ unit: fc.constantFrom('a', 'Z', '8', 'é'), minLength: 1, maxLength: 6 });
    await fc.assert(fc.asyncProperty(fc.array(text, { minLength: 2, maxLength: 5 }), fc.option(fc.nat(5), { nil: null }), async (values, rewrite) => {
      const fields = values.map((value, i) => ({ selector: '#field' + i, value: 'entered-' + value }));
      const index = rewrite === null ? null : rewrite % fields.length;
      await page.setContent('<form onsubmit="return false">' + fields.map((_, i) => '<input id="field' + i + '">').join('') +
          '<button id="submit">Submit</button><p id="error">Error</p></form>');
      await page.evaluate(index => {
        const inputs = document.querySelectorAll('input');
        inputs[inputs.length - 1].oninput = () => {
          if (index !== null)
            inputs[index].value = 'normalized';
        };
        document.body.dataset.submissions = '0';
        document.querySelector('form')!.addEventListener('submit', () => {
          document.body.dataset.submissions = String(Number(document.body.dataset.submissions) + 1);
        });
      }, index);
      const { report } = await run({ ...scenario, fields });
      expect(report.outcome).toBe(index === null ? 'completed' : 'incomplete');
      expect(report.submitAttempted).toBe(index === null);
      expect(await page.locator('body').getAttribute('data-submissions')).toBe(index === null ? '1' : '0');
      expect(report.incomplete).toEqual(index === null ? [] : ['field-value-mismatch']);
      for (const [i, field] of fields.entries())
        expect(await page.locator(field.selector).inputValue()).toBe(i === index ? 'normalized' : field.value);
      expect(JSON.stringify(report)).not.toContain('entered-');
    }), { numRuns: 9, examples: [[['old', 'last'], 0], [['a', 'normalized'], 1], [['a', 'b'], null]] });
  });

  it('submits the exact supplied values once and leaves unrelated fields unchanged', async () => {
    await fixture(`<form novalidate><input id=email value=original-email aria-describedby=error><textarea id=message aria-describedby=error>Original message</textarea><input id=unrelated value=untouched><button id=submit>Submit</button><p id=error></p></form><script>
      document.documentElement.dataset.submissions='[]';
      document.querySelector('form').onsubmit=e=>{e.preventDefault(); const s=JSON.parse(document.documentElement.dataset.submissions); s.push({email:email.value,message:message.value,unrelated:unrelated.value}); document.documentElement.dataset.submissions=JSON.stringify(s); error.textContent='Correct the supplied fields';};
    </script>`);
    const { report } = await run({ ...scenario, fields: [...scenario.fields, { selector: '#message', value: 'distinct second value' }] });
    expect(report).toMatchObject({ outcome: 'completed', findings: [] });
    expect(await page.evaluate(() => JSON.parse(document.documentElement.dataset.submissions ?? '[]'))).toEqual([
      { email: 'secret-invalid-value', message: 'distinct second value', unrelated: 'untouched' },
    ]);
    expect(await page.locator('#unrelated').inputValue()).toBe('untouched');
  });

  it('accepts native validation from a submit button without triggering extra invalid events', async () => {
    await fixture(`<form><input id=email type=email required><button id=submit>Submit</button><p id=error></p></form><script>document.documentElement.dataset.invalidEvents='0'; email.addEventListener('invalid',()=>document.documentElement.dataset.invalidEvents=String(Number(document.documentElement.dataset.invalidEvents)+1));</script>`);
    const { report } = await run();
    expect(report.observed.fields[0]).toMatchObject({ nativeInvalid: true, focused: true, nativeValidationPossible: true });
    expect(report.findings).toEqual([]);
    expect(await page.evaluate(() => Number(document.documentElement.dataset.invalidEvents))).toBe(1);
  });

  it.each<{ name: string; html: string; args?: unknown; check: (res: Awaited<ReturnType<typeof run>>) => Promise<void> | void }>([
    {
      name: 'associated errors and changed live-ancestor status without requiring every error to be live',
      html: `<form novalidate><input id=email aria-describedby=error><button id=submit>Submit</button><p id=error></p><div aria-live=polite><p id=status></p></div></form><script>document.querySelector('form').onsubmit=e=>{e.preventDefault(); email.setAttribute('aria-invalid','true'); error.textContent='Correct the email'; document.getElementById('status').textContent='Validation failed';}</script>`,
      args: withStatus,
      check: ({ report, response }) => {
        expect(report).toMatchObject({ outcome: 'completed', findings: [] });
        expect(report.observed.fields[0]).toMatchObject({ invalid: true, associatedErrors: ['#error'] });
        expect(report.observed.feedback[1]).toMatchObject({ changed: true, live: 'polite', exposed: true });
        expect(response.result()).toContain('Form validation audit: completed. Findings: 0. This check is limited to DOM/live-region signals; verify announcements and error suggestions manually.');
      },
    },
    {
      name: 'missing identification/association and hidden or ineffective feedback',
      html: `<form novalidate><input id=email aria-describedby=hint><p id=hint>Instructions</p><button id=submit>Submit</button><div aria-live=polite><p id=error aria-live=off></p><p id=status aria-hidden=true></p></div></form><script>document.querySelector('form').onsubmit=e=>{e.preventDefault(); error.textContent='Error'; document.getElementById('status').textContent='Failed';}</script>`,
      args: withStatus,
      check: ({ report, response }) => {
        expect(report.findings.map((f: { check: string }) => f.check)).toEqual(expect.arrayContaining(['invalid-field-not-identified', 'error-not-associated', 'feedback-not-exposed', 'status-not-programmatic']));
        expect(report.observed.feedback[0].live).toBe('off');
        expect(response.result()).toContain(`Form validation audit: completed. Findings: ${report.findings.length}. This check is limited to DOM/live-region signals; verify announcements and error suggestions manually.`);
      },
    },
    {
      name: 'aria-errormessage inoperative when aria-invalid is false',
      html: `<form novalidate><input id=email aria-invalid=false aria-errormessage=error><button id=submit>Submit</button><p id=error>Error</p></form><script>document.querySelector('form').onsubmit=e=>e.preventDefault()</script>`,
      check: ({ report }) => {
        expect(report.observed.fields[0].associatedErrors).toEqual([]);
        expect(report.findings.some((f: { check: string }) => f.check === 'error-not-associated')).toBe(true);
      },
    },
    {
      name: 'newly inserted focused summary recognized as feedback route',
      html: `<form novalidate><input id=email><button id=submit>Submit</button></form><script>document.querySelector('form').onsubmit=e=>{e.preventDefault(); email.setAttribute('aria-invalid','true'); const p=document.createElement('p'); p.id='error'; p.tabIndex=-1; p.textContent='Email is invalid'; document.body.append(p); p.focus();}</script>`,
      check: ({ report }) => {
        expect(report.observed.feedback[0]).toMatchObject({ changed: true, focused: true });
        expect(report.findings).toEqual([]);
      },
    },
    {
      name: 'inserted status text recognized only inside a retained, exposed live owner',
      html: `<form novalidate><input id=email aria-describedby=error><button id=submit>Submit</button><p id=error></p></form><section id=host></section><div id=replaced role=status></div><div id=hidden role=status hidden></div><script>
        const shadow = host.attachShadow({ mode: 'open' });
        shadow.innerHTML = '<div role=status></div>';
        document.querySelector('form').onsubmit = event => {
          event.preventDefault(); error.textContent = 'Correct email';
          shadow.firstElementChild.innerHTML = '<p id=retained-message>Retained</p>';
          replaced.outerHTML = '<div role=status><p id=replaced-message>Replaced</p></div>';
          hidden.hidden = false; hidden.innerHTML = '<p id=hidden-message>Revealed</p>';
        };
      </script>`,
      args: { ...scenario, expectedFeedback: [...scenario.expectedFeedback, ...['#retained-message', '#replaced-message', '#hidden-message'].map(selector => ({ selector, kind: 'status' }))] },
      check: ({ report }) => {
        expect(report.outcome).toBe('completed');
        expect(report.observed.feedback.slice(1)).toMatchObject([{ baselineLive: 'polite', live: 'polite' }, { baselineLive: null, live: 'polite' }, { baselineLive: null, live: 'polite' }]);
        expect(report.findings).toEqual(['#replaced-message', '#hidden-message'].map(selector => expect.objectContaining({ check: 'status-not-programmatic', selector })));
      },
    },
    {
      name: 'screen-reader-only status text accepted without a visible box',
      html: `<form novalidate><input id=email aria-describedby=error><button id=submit>Submit</button><p id=error></p><p id=status role=status style="position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0"></p></form><script>document.querySelector('form').onsubmit=e=>{e.preventDefault(); error.textContent='Correct email'; document.getElementById('status').textContent='Validation failed';}</script>`,
      args: withStatus,
      check: async ({ report }) => {
        expect(await page.locator('#status').ariaSnapshot()).toContain('Validation failed');
        expect(report).toMatchObject({ outcome: 'completed', findings: [] });
        expect(report.observed.feedback[1]).toMatchObject({ textPresent: true, exposed: true, changed: true, live: 'polite' });
      },
    },
    {
      name: 'closed details across shadow ancestry excludes body but keeps first summary exposed',
      html: `<div id=host></div><script>host.attachShadow({mode:'open'}).innerHTML='<form novalidate><input id=email aria-describedby=error><button id=submit>Submit</button><details><summary>Errors</summary><p id=error></p></details><div id=status role=status><details><summary>Current status</summary><p id=message>Old status</p></details></div></form>'; host.shadowRoot.querySelector('form').onsubmit=e=>{e.preventDefault(); host.shadowRoot.querySelector('#error').textContent='Correct email'; host.shadowRoot.querySelector('#message').textContent='Validation failed';};</script>`,
      args: { ...scenario, fields: [{ selector: '#host #email', value: scenario.fields[0].value }], submitSelector: '#host #submit', expectedFeedback: [{ selector: '#host #error', kind: 'error' }, { selector: '#host #status', kind: 'status' }] },
      check: async ({ report }) => {
        expect(await page.locator('#host #error').ariaSnapshot()).not.toContain('Correct email');
        expect(await page.locator('#host #status').ariaSnapshot()).toContain('Current status');
        expect(await page.locator('#host #status').ariaSnapshot()).not.toContain('Validation failed');
        expect(report.observed.feedback).toMatchObject([{ textPresent: false, exposed: false, changed: false }, { textPresent: true, exposed: true, changed: false }]);
        expect(report.findings.map((f: { check: string }) => f.check)).toEqual(expect.arrayContaining(['feedback-not-exposed', 'status-not-programmatic']));
      },
    },
    {
      name: 'shadow content hosted by the first summary stays exposed',
      html: `<form novalidate><input id=email><button id=submit>Submit</button></form><details><summary><span id=host></span> Account status</summary><p>Collapsed details content</p></details><script>host.attachShadow({mode:'open'}).innerHTML='<p id=feedback role=status></p>'; document.querySelector('form').onsubmit=e=>{e.preventDefault(); host.shadowRoot.querySelector('#feedback').textContent='Validation failed';};</script>`,
      args: { ...scenario, expectedFeedback: [{ selector: '#host #feedback', kind: 'status' }] },
      check: ({ report }) => {
        expect(report.observed.feedback[0]).toMatchObject({ textPresent: true, exposed: true, changed: true, live: 'polite' });
        const checks = report.findings.map((finding: { check: string }) => finding.check);
        expect(checks).not.toContain('feedback-not-exposed');
        expect(checks).not.toContain('status-not-programmatic');
      },
    },
    {
      name: 'display:contents text in collapsed details content not counted',
      html: `<form novalidate><input id=email><button id=submit>Submit</button></form><div id=status role=status><details><summary>Status</summary><span id=hidden style="display:contents"></span></details></div><script>document.querySelector('form').onsubmit=e=>{e.preventDefault(); document.getElementById('hidden').textContent='Validation failed';}</script>`,
      args: statusOnly,
      check: ({ report }) => expect(report.observed.feedback[0]).toMatchObject({ textPresent: true, exposed: true, changed: false }),
    },
    {
      name: 'direct text in closed details with no authored summary not counted',
      html: `<form novalidate><input id=email><button id=submit>Submit</button></form><details id=status role=status></details><script>document.querySelector('form').onsubmit=e=>{e.preventDefault(); document.getElementById('status').textContent='Validation failed';}</script>`,
      args: statusOnly,
      check: async ({ report }) => {
        expect(await page.locator('#status').textContent()).toBe('Validation failed');
        expect(report.observed.feedback[0]).toMatchObject({ textPresent: false, exposed: true, changed: false });
      },
    },
    {
      name: 'inactive slot fallback not exposed',
      html: `<form novalidate><input id=email><button id=submit>Submit</button></form><div id=host><span>Assigned content</span></div><script>host.attachShadow({mode:'open'}).innerHTML='<slot><p id=feedback role=status></p></slot>'; document.querySelector('form').onsubmit=e=>{e.preventDefault(); host.shadowRoot.querySelector('#feedback').textContent='Validation failed';};</script>`,
      args: { ...scenario, expectedFeedback: [{ selector: '#host #feedback', kind: 'status' }] },
      check: async ({ report }) => {
        expect(await page.locator('#host #feedback').textContent()).toBe('Validation failed');
        expect(await page.locator('#host').ariaSnapshot()).not.toContain('Validation failed');
        expect(report.observed.feedback[0]).toMatchObject({ present: true, textPresent: false, exposed: false, changed: false });
        expect(report.findings).toEqual(expect.arrayContaining(['feedback-not-exposed', 'status-not-programmatic'].map(check => expect.objectContaining({ check, selector: '#host #feedback' }))));
      },
    },
    {
      name: 'aria-hidden on intermediate nested slot preserved when sampling host',
      html: `<form novalidate><input id=email><button id=submit>Submit</button></form><div id=host role=status></div><script>host.attachShadow({mode:'open'}).innerHTML='<slot><slot aria-hidden=true><span id=feedback></span></slot></slot>'; document.querySelector('form').onsubmit=e=>{e.preventDefault(); host.shadowRoot.querySelector('#feedback').textContent='Validation failed';};</script>`,
      args: { ...scenario, expectedFeedback: [{ selector: '#host', kind: 'status' }] },
      check: async ({ report }) => {
        expect(await page.locator('#host #feedback').textContent()).toBe('Validation failed');
        expect(report.observed.feedback[0]).toMatchObject({ exposed: true, textPresent: false, changed: false });
      },
    },
    {
      name: 'open-shadow and rendered slot text without hidden or unassigned text',
      html: `<form novalidate><input id=email><button id=submit>Submit</button></form><div id=shadow-status role=status></div><div id=slot-status role=status><span slot=message>Visible assigned</span><span slot=hidden>Old hidden assigned</span><span slot=unassigned>Old unassigned</span></div><div id=fallback-status role=status></div><div id=text-hidden-status role=status>Old hidden text</div><div id=unassigned-host><p id=unassigned-feedback role=status>Old unassigned feedback</p></div><script>
        const s=document.getElementById('shadow-status'), sl=document.getElementById('slot-status'), fb=document.getElementById('fallback-status'), th=document.getElementById('text-hidden-status'), uh=document.getElementById('unassigned-host'), uf=document.getElementById('unassigned-feedback');
        s.attachShadow({mode:'open'}).innerHTML='<span>Old shadow message</span>';
        sl.attachShadow({mode:'open'}).innerHTML='<slot name=message>Fallback message</slot><div aria-hidden=true><slot name=hidden>Hidden fallback</slot></div>';
        fb.attachShadow({mode:'open'}).innerHTML='<slot>Visible fallback status</slot>';
        th.attachShadow({mode:'open'}).innerHTML='<div aria-hidden=true><slot></slot></div>';
        uh.attachShadow({mode:'open'}).innerHTML='<span>Rendered shadow child</span>';
        document.querySelector('form').onsubmit=e=>{e.preventDefault(); s.shadowRoot.querySelector('span').textContent='New shadow message'; sl.querySelector('[slot=hidden]').textContent='New hidden assigned'; sl.querySelector('[slot=unassigned]').textContent='New unassigned'; th.textContent='New hidden text'; uf.textContent='New unassigned feedback';};
      </script>`,
      args: { ...scenario, expectedFeedback: ['#shadow-status', '#slot-status', '#fallback-status', '#text-hidden-status', '#unassigned-host #unassigned-feedback'].map(selector => ({ selector, kind: 'status' })) },
      check: ({ report }) => {
        expect(report.observed.feedback).toMatchObject([
          { textPresent: true, exposed: true, changed: true, live: 'polite' },
          { textPresent: true, exposed: true, changed: false, live: 'polite' },
          { textPresent: true, exposed: true, changed: false, live: 'polite' },
          { textPresent: false, exposed: true, changed: false, live: 'polite' },
          { textPresent: false, exposed: false, changed: false, live: 'polite' },
        ]);
        expect(report.findings.map((f: { check: string; selector: string }) => [f.check, f.selector])).toEqual(expect.arrayContaining([
          ['status-not-programmatic', '#text-hidden-status'],
          ['feedback-not-exposed', '#unassigned-host #unassigned-feedback'],
          ['status-not-programmatic', '#unassigned-host #unassigned-feedback'],
        ]));
      },
    },
    {
      name: 'native validation through host-qualified open-shadow selectors',
      html: `<div id=host></div><script>host.attachShadow({mode:'open'}).innerHTML='<form><input id=email type=email required><button id=submit>Submit</button><p id=error></p></form>';</script>`,
      args: { ...scenario, fields: [{ ...scenario.fields[0], selector: '#host #email' }], submitSelector: '#host #submit', expectedFeedback: [{ selector: '#host #error', kind: 'error' }] },
      check: async ({ report }) => {
        expect(await page.locator('#host #email').count()).toBe(1);
        expect(await page.locator('#host #submit').count()).toBe(1);
        expect.soft(report).toMatchObject({ outcome: 'completed', findings: [] });
        expect.soft(report.observed.fields[0]).toMatchObject({ nativeInvalid: true, focused: true, nativeValidationPossible: true });
      },
    },
    {
      name: 'visibility:visible feedback overrides ancestor visibility:hidden',
      html: `<form novalidate><input id=email aria-describedby=error><button id=submit>Submit</button><div style="visibility:hidden"><p id=error style="visibility:visible"></p></div></form><script>document.querySelector('form').onsubmit=e=>{e.preventDefault(); error.textContent='Correct email';}</script>`,
      check: async ({ report }) => {
        expect(await page.locator('#error').isVisible()).toBe(true);
        expect.soft(report.observed.feedback[0]).toMatchObject({ changed: true, exposed: true });
        expect.soft(report.findings).toEqual([]);
      },
    },
    {
      name: 'meaningful associated error identifies field without aria-invalid',
      html: `<form novalidate><input id=email aria-describedby=error><button id=submit>Submit</button><p id=error></p></form><script>document.querySelector('form').onsubmit=e=>{e.preventDefault(); error.textContent='Correct the email'}</script>`,
      check: ({ report }) => {
        expect(report.observed.fields[0]).toMatchObject({ invalid: false, associatedErrors: ['#error'] });
        expect(report.findings).toEqual([]);
      },
    },
    {
      name: 'caller value reflected into aria-invalid is redacted from report',
      html: `<form novalidate><input id=email><button id=submit>Submit</button><p id=error></p></form><script>document.querySelector('form').onsubmit=e=>{e.preventDefault(); email.setAttribute('aria-invalid', email.value); error.textContent=email.value}</script>`,
      check: ({ report }) => {
        expect(report).toMatchObject({
          outcome: 'completed', submitTriggerCompleted: true,
          observed: { fields: [{ ariaInvalid: 'other' }], feedback: [{ changed: true }] },
        });
      },
    },
    {
      name: 'open-shadow IDREF uses same-root identity, not document duplicate ID',
      html: `<p id=error>Unrelated document error</p><div id=host></div><script>host.attachShadow({mode:'open'}).innerHTML='<input id=email aria-invalid=true aria-errormessage=error><button id=submit>Submit</button><p id=localError></p>'; host.shadowRoot.querySelector('#submit').onclick=()=>host.shadowRoot.querySelector('#localError').textContent='Correct email';</script>`,
      args: { ...scenario, expectedFeedback: [{ selector: '#error', kind: 'error' }, { selector: '#localError', kind: 'error' }] },
      check: ({ report }) => {
        expect(report.observed.fields[0].associatedErrors).toEqual([]);
        expect(report.findings.map((f: { check: string }) => f.check)).toContain('error-not-associated');
      },
    },
    {
      name: 'operative same-root aria-errormessage accepted for grammar invalidity',
      html: `<div id=host></div><script>host.attachShadow({mode:'open'}).innerHTML='<input id=email aria-invalid=grammar aria-errormessage=error><button id=submit>Submit</button><p id=error></p>'; host.shadowRoot.querySelector('#submit').onclick=()=>host.shadowRoot.querySelector('#error').textContent='Correct email';</script>`,
      check: ({ report }) => {
        expect(report.observed.fields[0]).toMatchObject({ invalid: true, associatedErrors: ['#error'] });
        expect(report.findings).toEqual([]);
      },
    },
  ])('validates form feedback: $name', async ({ html, args, check }) => {
    await fixture(html);
    await check(await run(args));
  });

  it.each([
    { semantics: 'no recognized live role', status: '<p id=status role=constructor></p>', live: null, programmatic: false },
    { semantics: 'status as the first concrete role', status: '<p id=status role="made-up section status region"></p>', live: 'polite', programmatic: true },
    { semantics: 'a recognized non-live role before status', status: '<p id=status role="region status"></p>', live: null, programmatic: false },
    { semantics: 'explicit off overriding a fallback role list', status: '<p id=status role="status region" aria-live=off></p>', live: 'off', programmatic: false },
    { semantics: 'implicit alert role', status: '<p id=status role=alert></p>', live: 'assertive', programmatic: true },
    { semantics: 'implicit log role with normalized spelling', status: '<p id=status role=" LOG "></p>', live: 'polite', programmatic: true },
    { semantics: 'implicit timer role overriding a polite ancestor', status: '<div aria-live=polite><p id=status role=timer aria-live=invalid></p></div>', live: 'off', programmatic: false },
  ])('reports changed exposed unfocused status with $semantics', async ({ status, live, programmatic }) => {
    await fixture(`<form novalidate><input id=email aria-describedby=error><button id=submit>Submit</button><p id=error></p>${status}</form><script>document.querySelector('form').onsubmit=e=>{e.preventDefault(); error.textContent='Correct email'; document.getElementById('status').textContent='Validation failed';}</script>`);
    const { report } = await run(withStatus);
    expect(report.observed.feedback[1]).toMatchObject({ changed: true, exposed: true, focused: false, live });
    expect(report.findings).toEqual(programmatic ? [] : [expect.objectContaining({ check: 'status-not-programmatic', selector: '#status' })]);
  });

  it.each([
    { hiddenBy: 'aria-hidden descendant', attributes: 'aria-hidden=true', visibleText: '', checks: ['feedback-not-exposed', 'status-not-programmatic'] },
    { hiddenBy: 'nested display none descendant', attributes: 'style="display:none"', visibleText: '', checks: ['feedback-not-exposed', 'status-not-programmatic'] },
    { hiddenBy: 'aria-hidden change alongside unchanged visible text', attributes: 'aria-hidden=true', visibleText: 'Existing status', checks: ['status-not-programmatic'] },
  ])('does not count a $hiddenBy as exposed changed feedback', async ({ attributes, visibleText, checks }) => {
    await fixture(`<form novalidate><input id=email aria-describedby=error><button id=submit>Submit</button><p id=error></p><p id=status role=status>${visibleText}<span ${attributes}><span id=hidden></span></span></p></form><script>document.querySelector('form').onsubmit=e=>{e.preventDefault(); error.textContent='Correct email'; document.getElementById('hidden').textContent='Validation failed';}</script>`);
    const { report } = await run(withStatus);
    expect(await page.locator('#status').ariaSnapshot()).not.toContain('Validation failed');
    expect(report.outcome).toBe('completed');
    expect.soft(report.findings).toEqual(checks.map(check => expect.objectContaining({ check, selector: '#status' })));
    expect.soft(report.observed.feedback[1]).toMatchObject({ textPresent: !!visibleText, changed: false });
  });

  it.each([
    { hiddenBy: 'a display:contents target in closed details', markup: '<details><summary>More</summary><div id=status role=status style="display:contents"></div></details>' },
    { hiddenBy: 'a display:contents target in hidden=until-found content', markup: '<div hidden=until-found><div id=status role=status style="display:contents"></div></div>' },
    { hiddenBy: 'hidden=until-found on the target', markup: '<p id=status role=status hidden=until-found></p>' },
  ])('does not expose feedback hidden by $hiddenBy', async ({ markup }) => {
    await fixture(`<form novalidate><input id=email><button id=submit>Submit</button></form>${markup}<script>document.querySelector('form').onsubmit=e=>{e.preventDefault(); document.getElementById('status').textContent='Validation failed';}</script>`);
    const { report } = await run(statusOnly);
    expect(report.observed.feedback[0]).toMatchObject({ present: true, textPresent: false, exposed: false, changed: false });
  });

  it.each([
    { name: '9999 empty elements', script: "document.querySelector('form').onsubmit=e=>{e.preventDefault(); error.append(document.createTextNode('Correct email')); for(let i=0;i<9999;i++) error.append(document.createElement('span'));};", truncated: false, textTruncated: false },
    { name: '10000 empty elements', script: "document.querySelector('form').onsubmit=e=>{e.preventDefault(); error.append(document.createTextNode('Correct email')); for(let i=0;i<10000;i++) error.append(document.createElement('span'));};", truncated: true, textTruncated: true },
    { name: '10000 character text', script: "document.querySelector('form').onsubmit=e=>{e.preventDefault(); error.textContent='x'.repeat(10000);};", truncated: false, textTruncated: false },
    { name: '10001 character text', script: "document.querySelector('form').onsubmit=e=>{e.preventDefault(); error.textContent='x'.repeat(10001);};", truncated: true, textTruncated: true },
    { name: 'truncated baseline followed by short text', script: "error.textContent='x'.repeat(10001); document.querySelector('form').onsubmit=e=>{e.preventDefault(); error.textContent='Correct email';};", truncated: true, textTruncated: false },
  ])('handles feedback traversal/length bounds: $name', async ({ script, truncated, textTruncated }) => {
    await fixture(`<form novalidate><input id=email aria-describedby=error><button id=submit>Submit</button><p id=error></p></form><script>${script}</script>`);
    const { report, response } = await run();
    expect(report).toMatchObject({
      outcome: truncated ? 'incomplete' : 'completed',
      incomplete: truncated ? ['feedback-text-truncated'] : [],
      observed: { feedback: [{ selector: '#error', textPresent: true, textTruncated }] },
      findings: [],
    });
    if (truncated && !textTruncated)
      expect(response.result()).toContain('Form validation audit: incomplete. Findings: 0. This check is limited to DOM/live-region signals; verify announcements and error suggestions manually.');
  });

  it('rejects fieldset-disabled fields and non-CSS feedback selectors before touching the form', async () => {
    await fixture('<form><input id=email value=original><fieldset disabled><input id=second></fieldset><button id=submit onclick="window.clicked=true">Submit</button><p id=error></p></form>');
    expect(await page.locator('#second').isDisabled()).toBe(true);
    await expect.soft(run({ ...scenario, fields: [...scenario.fields, { selector: '#second', value: 'must-not-be-filled' }] }))
        .rejects.toThrow('Fields must be enabled, editable text inputs or textareas.');
    expect.soft(await page.locator('#email').inputValue()).toBe('original');
    expect.soft(await page.locator('#second').inputValue()).toBe('');

    for (const selector of ['[', '#email >> nth=0']) {
      await expect(run({ ...scenario, expectedFeedback: [{ selector, kind: 'error' }] })).rejects.toThrow('is not a valid selector');
      expect(await page.locator('#email').inputValue()).toBe('original');
      expect(await page.evaluate(() => 'clicked' in window)).toBe(false);
    }
    expect(tool.schema.inputSchema.safeParse({ ...scenario, fields: [] }).success).toBe(false);
    expect(tool.schema.inputSchema.safeParse({ ...scenario, submitSelector: ' ' }).success).toBe(false);
  });

  it('stops on a submission popup without later observations and releases listeners', async () => {
    await fixture(`<form novalidate><input id=email aria-describedby=error><button id=submit>Submit</button><p id=error>Correct email</p></form><script>
      const feedback=document.getElementById('error');
      const reads = document.documentElement.dataset;
      reads.before = reads.after = '0';
      let phase = 'before';
      Object.defineProperty(feedback, 'childNodes', { get() {
        reads[phase] = String(Number(reads[phase]) + 1);
        return Reflect.get(Node.prototype, 'childNodes', this);
      } });
      document.querySelector('form').onsubmit=e=>{e.preventDefault(); phase='after'; window.open('about:blank');};
    </script>`);
    const listeners = { navigation: pageListenerCount(page, 'framenavigated'), popup: pageListenerCount(page, 'popup') };
    const popupOpened = page.waitForEvent('popup');
    try {
      const { report } = await run();
      const popup = await popupOpened;
      expect.soft(report).toMatchObject({ outcome: 'incomplete', incomplete: ['popup'], observed: { fields: [], feedback: [] }, findings: [] });
      const reads = await page.evaluate(() => ({ ...document.documentElement.dataset }));
      expect.soft(Number(reads.before)).toBeGreaterThan(0);
      expect.soft(Number(reads.after)).toBe(0);
      expect.soft(pageListenerCount(page, 'framenavigated')).toBe(listeners.navigation);
      expect.soft(pageListenerCount(page, 'popup')).toBe(listeners.popup);
      await popup.close();
    } finally {
      for (const popup of page.context().pages().filter(openPage => openPage !== page))
        await popup.close();
    }
  });

  it.each([
    {
      name: 'aborted before actions',
      html: '<input id=email><button id=submit>Submit</button><p id=error></p>',
      abortBefore: true,
      expected: { outcome: 'incomplete', incomplete: ['aborted'] },
      after: async () => expect(await page.locator('#email').inputValue()).toBe(''),
    },
    {
      name: 'navigation on submit',
      html: `<input id=email><button id=submit onclick="location.href='about:blank#next'">Submit</button><p id=error></p>`,
      expected: { outcome: 'incomplete', incomplete: expect.arrayContaining(['navigation']) },
    },
    {
      name: 'action failure on hidden input',
      html: '<input id=email style="display:none"><button id=submit onclick="window.clicked=true">Submit</button><p id=error></p>',
      expected: { outcome: 'incomplete', submitAttempted: false, incomplete: ['scenario-action-or-observation-failed'] },
      after: async () => expect(await page.evaluate(() => 'clicked' in window)).toBe(false),
    },
  ])('stops cleanly on interruption ($name) without leaking listeners', async ({ html, abortBefore, expected, after }) => {
    await fixture(html);
    const controller = new AbortController();
    if (abortBefore)
      controller.abort();
    const before = pageListenerCount(page, 'framenavigated');
    const { report } = await run(scenario, abortBefore ? controller.signal : undefined);
    expect(report).toMatchObject(expected);
    await after?.();
    expect(pageListenerCount(page, 'framenavigated')).toBe(before);
  });

  it.each([
    { name: 'a hung selector check', method: 'evaluateAll', reason: 'scenario-action-or-observation-failed' },
    { name: 'a hung fill that ignores its timeout', method: 'fill', reason: 'scenario-action-or-observation-failed' },
    { name: 'a fill that uses up the whole budget', method: 'fill', reason: 'time-budget' },
  ] as const)('reports $name as $reason', async ({ method, reason }) => {
    await fixture('<input id=email><button id=submit onclick="window.clicked=true">Submit</button><p id=error></p>');
    const stall = vi.spyOn(Object.getPrototypeOf(page.locator('#email')), method)
        .mockImplementation(() => {
          if (reason !== 'time-budget')
            return new Promise(() => {});
          const spent = Date.now() + 60_000;
          const clock = vi.spyOn(Date, 'now').mockReturnValue(spent);
          onTestFinished(() => clock.mockRestore());
          return Promise.resolve();
        });
    try {
      const { report } = await run(scenario);
      expect(report).toMatchObject({ outcome: 'incomplete', submitAttempted: false, incomplete: [reason] });
    } finally { stall.mockRestore(); }
    expect(await page.evaluate(() => 'clicked' in window)).toBe(false);
  });

  it.each(['fill', 'click'] as const)('cancels a pending direct %s before the control becomes actionable', async operation => {
    await fixture(`<form onsubmit="this.dataset.submitted='yes'; return false">
      <input id=email ${operation === 'fill' ? 'hidden' : ''}><button id=submit disabled>Submit</button>
    </form>`);
    const controller = new AbortController();
    const action = vi.spyOn(Object.getPrototypeOf(page.locator('#email')), operation);
    try {
      const audit = run(scenario, controller.signal);
      await vi.waitFor(() => expect(action).toHaveBeenCalledOnce());
      controller.abort();
      const { report } = await audit;
      expect(report).toMatchObject({ outcome: 'incomplete', incomplete: ['aborted'], submitAttempted: operation === 'click', submitTriggerCompleted: false });

      await page.evaluate(() => {
        document.querySelector('input')!.hidden = false;
        document.querySelector('button')!.disabled = false;
      });
      await expect(action.mock.results[0].value).rejects.toThrow(/abort/i);
      expect(await page.locator('#email').inputValue()).toBe(operation === 'fill' ? '' : scenario.fields[0].value);
      expect(await page.locator('form').getAttribute('data-submitted')).toBeNull();
    } finally {
      action.mockRestore();
    }
  });

  it('stops on fill modal and keeps modal as first interruption when abort follows submit modal', async () => {
    await fixture('<input id=email oninput="alert(\'pause\')"><input id=second><button id=submit onclick="window.clicked=true">Submit</button><p id=error></p>', { fresh: true });
    let dialog: Dialog | undefined;
    page.once('dialog', current => { dialog = current; });
    const fillModal = await run({ ...scenario, fields: [...scenario.fields, { selector: '#second', value: 'must-not-be-filled' }] });
    expect(fillModal.report).toMatchObject({ outcome: 'incomplete', submitAttempted: false, incomplete: ['modal'] });
    await dialog?.dismiss();
    expect(await page.locator('#second').inputValue()).toBe('');
    expect(await page.evaluate(() => 'clicked' in window)).toBe(false);
    expect(pageListenerCount(page, 'framenavigated')).toBe(0);

    await fixture(`<form novalidate><input id=email><button id=submit>Submit</button><p id=error></p></form><script>document.querySelector('form').onsubmit=e=>{e.preventDefault(); alert('pause')}</script>`, { fresh: true });
    const controller = new AbortController();
    let submitDialog: Dialog | undefined;
    page.once('dialog', current => { submitDialog = current; controller.abort(); });
    const submitModal = await run(scenario, controller.signal);
    expect(controller.signal.aborted).toBe(true);
    expect(submitModal.report).toMatchObject({ outcome: 'incomplete', submitAttempted: true, incomplete: ['modal'], observed: { fields: [], feedback: [] } });
    await submitDialog?.dismiss();
  });

  it.each([
    { change: 'appears 100ms after submission', script: "setTimeout(()=>{error.textContent='Correct email'},100)", feedback: { present: true, textPresent: true, changed: true } },
    { change: 'is removed 50ms after submission', script: "error.textContent='Correct email'; setTimeout(()=>error.remove(),50)", feedback: { present: false, textPresent: false, changed: false } },
  ])('reads feedback at the end of the observation window when it $change', async ({ script, feedback }) => {
    await fixture(`<form novalidate><input id=email aria-describedby=error><button id=submit>Submit</button><p id=error></p></form><script>document.querySelector('form').onsubmit=e=>{e.preventDefault(); ${script}}</script>`);
    const { report } = await run({ ...scenario, timeoutMs: 300 });
    expect(report.outcome).toBe('completed');
    expect(report.observed.feedback[0]).toMatchObject(feedback);
  });

  it('aborts a pending DOM read without waiting for the page or leaving a scenario listener', async () => {
    await fixture('<input id=email><button id=submit onclick="window.clicked=true">Submit</button><p id=error></p>', { fresh: true });
    const controller = new AbortController();
    await page.exposeFunction('cancelAudit', () => controller.abort());
    const held: http.ServerResponse[] = [];
    const blocking = Promise.withResolvers<void>();
    const release = () => {
      for (const response of held.splice(0))
        response.writeHead(200, { 'access-control-allow-origin': '*' }).end();
    };
    const { origin } = await startHttpServer((_, response) => { held.push(response); blocking.resolve(); });
    try {
      await page.evaluate(url => {
        let reads = 0;
        Object.defineProperty(document.querySelector('#email'), 'readOnly', { get() {
          document.documentElement.dataset.readOnlyReads = String(++reads);
          window.cancelAudit();
          const request = new XMLHttpRequest();
          request.open('GET', url, false);
          request.send();
          return false;
        } });
      }, `${origin}/release`);
      const { report } = await run(scenario, controller.signal);
      await blocking.promise;
      expect(held).toHaveLength(1);
      expect(report).toMatchObject({ outcome: 'incomplete', incomplete: ['aborted'], submitAttempted: false });
      expect(pageListenerCount(page, 'framenavigated')).toBe(0);
      release();
      expect(await page.evaluate(() => document.documentElement.dataset.readOnlyReads)).toBe('1');
      expect(await page.locator('#email').inputValue()).toBe('');
      expect(await page.evaluate(() => 'clicked' in window)).toBe(false);
    } finally {
      release();
    }
  });

  it('bounds a stalled handle cleanup instead of waiting without limit', async () => {
    await fixture('<form novalidate><input id=email><button id=submit onclick="window.clicked=true">Submit</button><p id=error></p></form>');
    const probe = await page.locator('#email').elementHandle();
    await probe?.dispose();
    const dispose = vi.spyOn(Object.getPrototypeOf(probe), 'dispose').mockImplementation(() => new Promise(() => {}));
    try {
      const { report } = await run({ ...scenario, interactionMode: undefined });
      expect(report).toMatchObject({ outcome: 'incomplete', submitAttempted: false, incomplete: ['scenario-action-or-observation-failed'] });
      expect(await page.evaluate(() => 'clicked' in window)).toBe(false);
    } finally { dispose.mockRestore(); }
  }, 10000);
});

describe('keyboard form scenarios', () => {
  async function readFixtureData(key: 'events' | 'values'): Promise<unknown[]> {
    const data = await page.evaluate(key => document.documentElement.dataset[key], key);
    assert(typeof data === 'string');
    const entries: unknown = JSON.parse(data);
    assert(Array.isArray(entries));
    return entries;
  }

  it('uses the default keyboard route from current focus and submits exact replacement values without pointer events', async () => {
    await fixture(`<button id=start>Start</button><form novalidate><input id=email value=old aria-describedby=error><textarea id=message aria-describedby=error>old</textarea><input id=unrelated value=untouched><button id=submit>Submit</button><p id=error></p></form><script>
      document.documentElement.dataset.events='[]';
      for(const type of ['keydown','input','change','blur','pointerdown','mousedown']) document.addEventListener(type,e=>{const events=JSON.parse(document.documentElement.dataset.events); events.push({type,id:e.target.id,key:e.key}); document.documentElement.dataset.events=JSON.stringify(events)},true);
      start.focus();
      document.querySelector('form').onsubmit=e=>{e.preventDefault(); document.documentElement.dataset.values=JSON.stringify([email.value,message.value,unrelated.value]); error.textContent='Correct fields';};
    </script>`);
    const { report } = await run({ ...scenario, interactionMode: undefined, fields: [scenario.fields[0], { selector: '#message', value: 'Unicode 🌱\nnext' }] });
    expect(report.outcome).toBe('completed');
    expect(await readFixtureData('values')).toEqual(['secret-invalid-value', 'Unicode 🌱\nnext', 'untouched']);
    const events = await readFixtureData('events');
    expect(events[0]).toMatchObject({ type: 'keydown', id: 'start', key: 'Tab' });
    for (const type of ['pointerdown', 'mousedown'])
      expect(events).not.toContainEqual(expect.objectContaining({ type }));
    for (const id of ['email', 'message'])
      expect(events).toEqual(expect.arrayContaining(['keydown', 'input', 'change', 'blur'].map(type => expect.objectContaining({ type, id }))));
    expect(events).toContainEqual(expect.objectContaining({ type: 'keydown', id: 'submit', key: 'Enter' }));
  });

  it.each([
    { name: 'unreachable target', attributes: 'tabindex=-1', script: '', reason: 'target-not-reached' },
    { name: 'maxlength truncation', attributes: 'maxlength=3', script: '', reason: 'field-value-mismatch' },
    { name: 'focus stolen on input', attributes: '', script: "email.addEventListener('input',()=>other.focus())", reason: 'focus-changed' },
    { name: 'value mutated on blur', attributes: `onblur="this.value='changed'"`, script: '', reason: 'field-value-mismatch' },
  ])('does not submit when a keyboard field cannot retain the scenario ($name)', async ({ attributes, script, reason }) => {
    await fixture(`<form novalidate><input id=email ${attributes}><input id=other><button id=submit>Submit</button><p id=error></p></form><script>${script}; document.querySelector('form').onsubmit=e=>{e.preventDefault(); document.documentElement.dataset.submitted='yes'};</script>`);
    const { report, response } = await run({ ...scenario, interactionMode: undefined });
    expect(report).toMatchObject({ outcome: 'incomplete', submitAttempted: false, findings: [], incomplete: [reason] });
    expect(response.result()).toContain('This check is limited to DOM/live-region signals');
    expect(await page.evaluate(() => document.documentElement.dataset.submitted)).toBeUndefined();
    expect(await page.locator('#other').inputValue()).toBe('');
  });

  it('rejects a single-line keyboard field value containing newline before mutating or submitting', async () => {
    await fixture(`<form novalidate><input id=email value=original><input id=other value=untouched><button id=submit>Submit</button><p id=error></p></form><script>document.querySelector('form').onsubmit=e=>{e.preventDefault();document.documentElement.dataset.submitted='yes'};</script>`);
    await expect(run({ ...scenario, interactionMode: 'keyboard', fields: [{ selector: '#other', value: 'changed' }, { selector: '#email', value: 'invalid\nvalue' }] })).rejects.toThrow('Single-line keyboard form values cannot contain CR or LF.');
    expect(await page.locator('#email').inputValue()).toBe('original');
    expect(await page.locator('#other').inputValue()).toBe('untouched');
    expect(await page.evaluate(() => document.documentElement.dataset.submitted)).toBeUndefined();
  });

  it('does not edit or implicitly submit a single-line replacement for a multiline field', async () => {
    await fixture(`<form onsubmit="this.dataset.submitted='yes'; return false">
      <input id=email><textarea id=message></textarea><button id=submit>Submit</button>
    </form><script>
      email.oninput = () => { message.outerHTML = '<input id=message value=original>'; };
    </script>`);
    const { report } = await run({ ...scenario, interactionMode: 'keyboard', fields: [
      { selector: '#email', value: 'a' }, { selector: '#message', value: 'first\nsecond' },
    ] });
    expect(report).toMatchObject({ outcome: 'incomplete', submitAttempted: false, incomplete: ['focus-changed'] });
    expect(await page.locator('input#message').inputValue()).toBe('original');
    expect(await page.locator('form').getAttribute('data-submitted')).toBeNull();
  });

  it('stops when keyboard input opens a modal without typing into later fields', async () => {
    await fixture('<input id=email oninput="if(this.value)alert(\'pause\')"><input id=second><button id=submit>Submit</button><p id=error></p>', { fresh: true });
    let dialog: Dialog | undefined;
    page.once('dialog', current => { dialog = current; });
    const { report } = await run({ ...scenario, interactionMode: undefined, fields: [...scenario.fields, { selector: '#second', value: 'later' }] });
    expect(report).toMatchObject({ outcome: 'incomplete', submitAttempted: false, incomplete: ['modal'], findings: [] });
    await dialog?.dismiss();
    expect(await page.locator('#second').inputValue()).toBe('');
  });

  it('stops typing after cancellation without later keys or submission', async () => {
    await fixture('<form novalidate><input id=email><button id=submit>Submit</button><p id=error></p></form>', { fresh: true });
    const controller = new AbortController();
    await page.exposeFunction('cancelAudit', () => controller.abort());
    await page.evaluate(() => {
      const input = document.querySelector('input');
      if (input instanceof HTMLInputElement) {
        input.addEventListener('input', () => {
          if (input.value)
            window.cancelAudit();
        });
      }
    });
    const { report } = await run({ ...scenario, interactionMode: undefined }, controller.signal);
    expect(report).toMatchObject({ outcome: 'incomplete', submitAttempted: false, incomplete: ['aborted'], findings: [] });
    const value = await page.locator('#email').inputValue();
    expect(value.length).toBeGreaterThan(0);
    expect(value.length).toBeLessThan(scenario.fields[0].value.length);
    await page.waitForTimeout(50);
    expect(await page.locator('#email').inputValue()).toBe(value);
    expect(pageListenerCount(page, 'framenavigated')).toBe(0);
  });

  it('resolves a rerendered later field and replaces an existing value with empty text in an open shadow root', async () => {
    await fixture(`<form novalidate><input id=email aria-describedby=error><input id=second aria-describedby=error><button id=submit>Submit</button><p id=error></p></form><script>email.onblur=()=>{second.outerHTML='<input id=second aria-describedby=error>'};document.querySelector('form').onsubmit=e=>{e.preventDefault(); document.documentElement.dataset.values=JSON.stringify([email.value,second.value]);error.textContent='Correct fields'};</script>`);
    const rerendered = await run({ ...scenario, interactionMode: undefined, fields: [...scenario.fields, { selector: '#second', value: 'later' }] });
    expect(rerendered.report.outcome).toBe('completed');
    expect(await readFixtureData('values')).toEqual([scenario.fields[0].value, 'later']);

    await fixture(`<div id=host></div><script>host.attachShadow({mode:'open'}).innerHTML='<form novalidate><input id=email value=old aria-describedby=error><button id=submit>Submit</button><p id=error></p></form>'; const root=host.shadowRoot; root.querySelector('form').onsubmit=e=>{e.preventDefault(); document.documentElement.dataset.submitted=root.querySelector('input').value; root.querySelector('#error').textContent='Required'};</script>`);
    const shadowEmpty = await run({ ...scenario, interactionMode: undefined, fields: [{ selector: '#host #email', value: '' }], submitSelector: '#host #submit', expectedFeedback: [{ selector: '#host #error', kind: 'error' }] });
    expect(shadowEmpty.report.outcome).toBe('completed');
    expect(await page.evaluate(() => document.documentElement.dataset.submitted)).toBe('');
  });
});
