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

import { logUnhandledError } from '../utils/log.js';
import type { Client } from '@modelcontextprotocol/client';

const disposedError = () => new Error('The client slot was disposed before the replacement could be published.');

function createQueue() {
  let chain: Promise<unknown> = Promise.resolve();
  return <T>(step: () => Promise<T>): Promise<T> => {
    const result = chain.then(step);
    chain = result.catch(() => {});
    return result;
  };
}

export class SharedClientSlot {
  private _current: Client | undefined;
  private _enqueue = createQueue();
  private _leases = new Map<Client, { count: number, retired: boolean }>();
  private _closing = new Set<Promise<void>>();
  private _disposed = false;

  acquire(): Client | undefined {
    if (this._disposed || !this._current)
      return undefined;
    const lease = this._leases.get(this._current);
    if (lease)
      lease.count++;
    return this._current;
  }

  async release(client: Client): Promise<void> {
    const lease = this._leases.get(client);
    if (!lease)
      return;
    if ((lease.count = Math.max(0, lease.count - 1)) === 0 && lease.retired) {
      this._leases.delete(client);
      await this._close(client);
    }
  }

  private _close(client: Client): Promise<void> {
    const closing = client.close().catch(logUnhandledError).finally(() => this._closing.delete(closing));
    this._closing.add(closing);
    return closing;
  }

  async withLease<T>(client: Client, use: () => Promise<T>): Promise<T> {
    const lease = this._leases.get(client);
    if (lease)
      lease.count++;
    try {
      return await use();
    } finally {
      if (lease)
        void this.release(client);
    }
  }

  replace(connect: (() => Promise<Client>) | undefined, options: { lease?: boolean, publish?: (next: Client | undefined) => void } = {}): Promise<Client | undefined> {
    return this._enqueue(async () => {
      if (this._disposed) {
        if (!connect)
          return undefined;
        throw disposedError();
      }
      const next = connect ? await connect() : undefined;
      if (this._disposed && next) {
        await this._close(next);
        throw disposedError();
      }
      await this._swap(next, options);
      return next;
    });
  }

  clearAfter<T>(prepare: () => Promise<T>): Promise<T> {
    return this._enqueue(async () => {
      if (this._disposed)
        throw disposedError();
      const prepared = await prepare();
      if (!this._disposed)
        await this._swap(undefined, {});
      return prepared;
    });
  }

  private async _swap(next: Client | undefined, options: { lease?: boolean, publish?: (next: Client | undefined) => void }): Promise<void> {
    const previous = this._current;
    this._current = next;
    if (next)
      this._leases.set(next, { count: options.lease === false ? 0 : 1, retired: false });
    options.publish?.(next);
    if (!previous)
      return;
    const lease = this._leases.get(previous);
    if (lease && lease.count > 0) {
      lease.retired = true;
    } else {
      this._leases.delete(previous);
      await this._close(previous);
    }
  }

  async dispose(): Promise<void> {
    this._disposed = true;
    await this._enqueue(async () => {
      const clients = [...this._leases.keys()];
      this._leases.clear();
      this._current = undefined;
      for (const client of clients)
        void this._close(client);
      await Promise.all([...this._closing]);
    });
  }
}

export abstract class ProxyClientOwner {
  protected readonly _ownedSlot = new SharedClientSlot();
  protected _currentSlot = this._ownedSlot;
  protected _currentClient: Client | undefined;
  protected _currentClientIsDefault = false;
  protected _closed = false;
  private _enqueueTransition = createQueue();

  protected abstract _setCurrentClient(connect: () => Promise<Client>, notifyOnChange: boolean, isDefault: boolean): Promise<void>;

  protected _useClient(slot: SharedClientSlot, client: Client | undefined, isDefault: boolean): void {
    this._currentSlot = slot;
    this._currentClient = client;
    this._currentClientIsDefault = isDefault;
  }

  protected _acquireShared(slot: SharedClientSlot | undefined): boolean {
    const client = slot?.acquire();
    if (!slot || !client)
      return false;
    this._useClient(slot, client, false);
    return true;
  }

  protected _assertOpen(): void {
    if (this._closed)
      throw new Error('The connection closed before the switch could run.');
  }

  protected _queueSharedSwitch(apply: () => Promise<void>): Promise<void> {
    return this._enqueueTransition(() => { this._assertOpen(); return apply(); });
  }

  protected async _applySharedSwitch(slot: SharedClientSlot, connect: () => Promise<Client>, toDefault: boolean): Promise<void> {
    const previousShared = this._currentSlot === this._ownedSlot ? undefined : this._currentClient;
    const connectWhileOpen = async () => { this._assertOpen(); return await connect(); };
    const defaultClient = toDefault ? await slot.clearAfter(connectWhileOpen) : undefined;
    const shared = toDefault ? undefined : await slot.replace(connectWhileOpen);
    if (this._closed) {
      await defaultClient?.close().catch(logUnhandledError);
      if (shared)
        await slot.release(shared);
      return;
    }
    if (defaultClient) {
      try {
        await this._setCurrentClient(async () => defaultClient, false, true);
      } catch (error) {
        await defaultClient.close().catch(logUnhandledError);
        throw error;
      }
    } else if (shared) {
      this._useClient(slot, shared, false);
      await this._ownedSlot.replace(undefined);
    }
    if (previousShared)
      await slot.release(previousShared);
  }

  protected _closeClients(): void {
    this._closed = true;
    void this._ownedSlot.dispose().catch(logUnhandledError);
    void this._enqueueTransition(async () => {
      if (this._currentSlot !== this._ownedSlot && this._currentClient)
        await this._currentSlot.release(this._currentClient);
    }).catch(logUnhandledError);
  }
}
