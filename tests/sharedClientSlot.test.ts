/**
 * Copyright (c) Microsoft Corporation.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 * http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import { SharedClientSlot } from '../src/mcp/sharedClientSlot.js';

import type { Client } from '@modelcontextprotocol/client';

// A client whose close() stays pending until the test finishes it.
function makeFakeClient() {
  let finishClose: (() => void) | undefined;
  const fake = {
    closeCalls: 0,
    closed: false,
    finishClose: () => finishClose?.(),
    close: async () => {
      fake.closeCalls++;
      await new Promise<void>(resolve => { finishClose = resolve; });
      fake.closed = true;
    },
  };
  return fake;
}

describe('SharedClientSlot', () => {
  it('dispose waits for every retired close that release already started, in any completion order', async () => {
    await fc.assert(fc.asyncProperty(fc.uniqueArray(fc.nat(15), { minLength: 1, maxLength: 6 }), async priorities => {
      const slot = new SharedClientSlot();
      const outgoing = priorities.map(priority => ({ priority, client: makeFakeClient() }));
      for (const { client } of outgoing)
        await slot.replace(async () => client as unknown as Client);
      const current = makeFakeClient();
      await slot.replace(async () => current as unknown as Client);
      const releases = outgoing.map(({ client }) => slot.release(client as unknown as Client));
      expect(outgoing.map(({ client }) => client.closeCalls)).toEqual(priorities.map(() => 1));

      let disposed = false;
      const disposing = slot.dispose().then(() => { disposed = true; });
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(current.closeCalls).toBe(1);
      current.finishClose();
      for (const { client } of outgoing.sort((a, b) => a.priority - b.priority)) {
        await new Promise<void>(resolve => setImmediate(resolve));
        expect(disposed).toBe(false);
        client.finishClose();
      }

      await Promise.all([disposing, ...releases]);
      for (const client of [current, ...outgoing.map(provider => provider.client)]) {
        expect(client.closed).toBe(true);
        expect(client.closeCalls).toBe(1);
      }
    }), { numRuns: 12, examples: [[[0]], [[2, 0, 1]]] });
  });

  it('refuses to connect or publish a replacement once disposed', async () => {
    const slot = new SharedClientSlot();
    const current = { closeCalls: 0, close: async () => { current.closeCalls++; } };
    await slot.replace(async () => current as unknown as Client);
    let connects = 0;

    const disposing = slot.dispose();
    const queued = slot.replace(async () => {
      connects++;
      return { close: async () => {} } as unknown as Client;
    });
    await disposing;

    await expect(queued).rejects.toThrow('disposed');
    expect(connects).toBe(0);
    await expect(slot.replace(undefined)).resolves.toBeUndefined();
    expect(slot.acquire()).toBeUndefined();
    expect(current.closeCalls).toBe(1);
  });

  it('closes a candidate that finishes connecting after dispose() instead of publishing it', async () => {
    const slot = new SharedClientSlot();
    const candidate = { closeCalls: 0, close: async () => { candidate.closeCalls++; } };
    let finishConnect!: () => void;
    const connected = new Promise<void>(resolve => { finishConnect = resolve; });
    let published = false;

    const replacing = slot.replace(async () => {
      await connected;
      return candidate as unknown as Client;
    }, { publish: () => { published = true; } });
    await new Promise(resolve => setTimeout(resolve, 0));
    const disposing = slot.dispose();
    finishConnect();

    await expect(replacing).rejects.toThrow('disposed');
    await disposing;
    expect(published).toBe(false);
    expect(candidate.closeCalls).toBe(1);
    expect(slot.acquire()).toBeUndefined();
  });

  it('clears only once clearAfter() preparation succeeds, and runs a replacement queued meanwhile afterwards', async () => {
    const slot = new SharedClientSlot();
    const first = { closeCalls: 0, close: async () => { first.closeCalls++; } };
    await slot.replace(async () => first as unknown as Client, { lease: false });

    // A failed preparation leaves the current client published.
    await expect(slot.clearAfter(async () => { throw new Error('prepare failed'); })).rejects.toThrow('prepare failed');
    expect(slot.acquire()).toBe(first);
    void slot.release(first as unknown as Client);
    expect(first.closeCalls).toBe(0);

    // A replacement queued while preparation runs waits for the clear, and
    // is not erased by it.
    let finishPrepare!: () => void;
    const prepared = new Promise<void>(resolve => { finishPrepare = resolve; });
    const clearing = slot.clearAfter(async () => {
      await prepared;
      return 'default';
    });
    const second = { close: async () => {} };
    let connects = 0;
    const replacing = slot.replace(async () => {
      connects++;
      return second as unknown as Client;
    }, { lease: false });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(connects).toBe(0);
    expect(slot.acquire()).toBe(first);
    void slot.release(first as unknown as Client);

    finishPrepare();
    await expect(clearing).resolves.toBe('default');
    await replacing;
    expect(first.closeCalls).toBe(1);
    expect(slot.acquire()).toBe(second);
    await slot.dispose();
  });
  it('rejects a clearAfter() queued behind a replacement without preparing once disposed', async () => {
    const slot = new SharedClientSlot();
    let finishConnect!: () => void;
    const connected = new Promise<void>(resolve => { finishConnect = resolve; });
    const replacing = slot.replace(async () => {
      await connected;
      return { close: async () => {} } as unknown as Client;
    });
    let prepares = 0;
    const clearing = slot.clearAfter(async () => {
      prepares++;
      return 'default';
    });
    await new Promise(resolve => setTimeout(resolve, 0));
    const disposing = slot.dispose();
    finishConnect();

    await expect(replacing).rejects.toThrow('disposed');
    await expect(clearing).rejects.toThrow('disposed');
    await disposing;
    expect(prepares).toBe(0);
  });

  it('hands out no lease once dispose() has been called', async () => {
    const slot = new SharedClientSlot();
    const current = { closeCalls: 0, close: async () => { current.closeCalls++; } };
    await slot.replace(async () => current as unknown as Client, { lease: false });
    let finishConnect!: () => void;
    const connected = new Promise<void>(resolve => { finishConnect = resolve; });
    const replacing = slot.replace(async () => {
      await connected;
      return { close: async () => {} } as unknown as Client;
    });
    await new Promise(resolve => setTimeout(resolve, 0));

    // dispose() is queued behind the replacement; until its cleanup runs
    // the slot still holds `current`, which that cleanup will close.
    const disposing = slot.dispose();
    expect(slot.acquire()).toBeUndefined();
    finishConnect();
    await expect(replacing).rejects.toThrow('disposed');
    await disposing;
    expect(current.closeCalls).toBe(1);
  });
});

it('retires each provider only after its final lease across switches and failed preparations', async () => {
  const step = fc.constantFrom('replace', 'acquire', 'release', 'clear', 'fail');
  await fc.assert(fc.asyncProperty(fc.array(step, { maxLength: 32 }), async steps => {
    const slot = new SharedClientSlot();
    type Provider = { close: ReturnType<typeof vi.fn>, leases: number };
    const providers: Provider[] = [];
    const leases: Provider[] = [];
    let current: Provider | undefined;
    for (const action of ['replace', ...steps]) {
      if (action === 'replace') {
        current = { close: vi.fn(async () => {}), leases: 0 };
        providers.push(current);
        const client = current as unknown as Client;
        await slot.replace(async () => client, { lease: false });
      } else if (action === 'acquire') {
        expect(slot.acquire()).toBe(current);
        if (current) {
          leases.push(current);
          current.leases++;
        }
      } else if (action === 'release' && leases.length) {
        const oldest = leases.shift()!;
        oldest.leases--;
        await slot.release(oldest as unknown as Client);
      } else if (action === 'clear') {
        await slot.clearAfter(async () => {});
        current = undefined;
      } else if (action === 'fail') {
        await expect(slot.clearAfter(async () => { throw new Error('default unavailable'); })).rejects.toThrow('default unavailable');
      }
      for (const provider of providers)
        expect(provider.close).toHaveBeenCalledTimes(provider !== current && provider.leases === 0 ? 1 : 0);
    }
    const disposing = slot.dispose();
    expect(slot.acquire()).toBeUndefined();
    await disposing;
    for (const provider of providers)
      expect(provider.close).toHaveBeenCalledTimes(1);
  }), { examples: [[['acquire', 'acquire', 'replace', 'fail', 'release', 'clear', 'release']]] });
});

it('disposal during connection rejects every queued transition before it can acquire or publish', async () => {
  await fc.assert(fc.asyncProperty(fc.array(fc.boolean(), { minLength: 1, maxLength: 9 }), async clears => {
    const slot = new SharedClientSlot();
    const current = { close: vi.fn(async () => {}) };
    const incoming = { close: vi.fn(async () => {}) };
    await slot.replace(async () => current as unknown as Client, { lease: false });
    const admitted = Promise.withResolvers<void>();
    const proceed = Promise.withResolvers<void>();
    const publish = vi.fn();
    const replacing = slot.replace(async () => {
      admitted.resolve();
      await proceed.promise;
      return incoming as unknown as Client;
    }, { publish });
    await admitted.promise;
    const neverConnect = vi.fn(async () => incoming as unknown as Client);
    const queued = clears.map(clear => clear ? slot.clearAfter(neverConnect) : slot.replace(neverConnect));
    const settled = Promise.allSettled([replacing, ...queued]);
    const disposing = slot.dispose();
    expect(slot.acquire()).toBeUndefined();
    proceed.resolve();
    for (const result of await settled)
      expect(result).toMatchObject({ status: 'rejected', reason: expect.objectContaining({ message: expect.stringContaining('disposed') }) });
    await disposing;
    expect(neverConnect).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
    expect(incoming.close).toHaveBeenCalledTimes(1);
    expect(current.close).toHaveBeenCalledTimes(1);
  }), { numRuns: 20, examples: [[[true, false]]] });
});
