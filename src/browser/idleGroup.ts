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

import { logUnhandledError } from '@/utils/log';

export type IdleMember = {
  idleDeadline(): number | undefined;
  closeForIdle(): Promise<void>;
  onIdleClosing(closing: Promise<void>): void;
};

export class IdleGroup {
  private _members = new Set<IdleMember>();
  private _timer: ReturnType<typeof setTimeout> | undefined;
  private _closing: Promise<void> | undefined;

  constructor(private _onClosed: () => void, private _onEmpty: () => void) {}

  get closing(): Promise<void> | undefined { return this._closing; }

  join(member: IdleMember): void {
    this._members.add(member);
    this.schedule();
  }

  leave(member: IdleMember): void {
    if (!this._members.delete(member))
      return;
    this.schedule();
    if (!this._members.size && !this._closing)
      this._onEmpty();
  }

  schedule(): void {
    clearTimeout(this._timer);
    this._timer = undefined;
    if (this._closing || !this._members.size)
      return;
    let deadline = 0;
    for (const member of this._members) {
      const memberDeadline = member.idleDeadline();
      if (memberDeadline === undefined)
        return;
      deadline = Math.max(deadline, memberDeadline);
    }
    this._timer = setTimeout(() => {
      this._timer = undefined;
      const members = [...this._members];
      const { promise: closing, resolve: finishClosing, reject: failClosing } = Promise.withResolvers<void>();
      this._closing = closing;
      Promise.all(members.map(member => member.closeForIdle())).then(() => {
        this._onClosed();
        finishClosing();
      }, failClosing);
      for (const member of members)
        member.onIdleClosing(closing);
      void closing.catch(logUnhandledError);
    }, Math.max(0, deadline - Date.now()));
    this._timer.unref?.();
  }
}

export class IdleGroupRegistry<Key extends object> {
  private _groups = new WeakMap<Key, IdleGroup>();

  closingFor(key: Key): Promise<void> | undefined { return this._groups.get(key)?.closing; }

  join(key: Key, member: IdleMember): IdleGroup {
    let group = this._groups.get(key);
    if (!group) {
      const removeIfCurrent = () => {
        if (this._groups.get(key) === group)
          this._groups.delete(key);
      };
      group = new IdleGroup(removeIfCurrent, removeIfCurrent);
      this._groups.set(key, group);
    }
    group.join(member);
    return group;
  }
}
