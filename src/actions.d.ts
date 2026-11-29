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

type SelectorAction = {
  selector: string;
  ref?: string;
} & (
  | {
    name: 'click';
    button: 'left' | 'middle' | 'right';
    modifiers: number;
    clickCount: number;
    position?: { x: number; y: number };
  }
  | { name: 'check' }
  | { name: 'uncheck' }
  | { name: 'fill'; text: string }
  | { name: 'press'; key: string; modifiers: number }
  | { name: 'select'; options: string[] }
  | { name: 'setInputFiles'; files: string[] }
  | { name: 'assertText'; text: string; substring: boolean }
  | { name: 'assertValue'; value: string }
  | { name: 'assertChecked'; checked: boolean }
  | { name: 'assertVisible' }
  | { name: 'assertSnapshot'; ariaSnapshot: string }
);

export type Action = {
  signals: Signal[];
  ariaSnapshot?: string;
} & (
  | SelectorAction
  | { name: 'closePage' }
  | { name: 'openPage'; url: string }
  | { name: 'navigate'; url: string }
);

export type Signal =
  | { name: 'navigation'; url: string }
  | { name: 'popup'; popupAlias: string }
  | { name: 'download'; downloadAlias: string }
  | { name: 'dialog'; dialogAlias: string };

type FrameDescription = {
  pageGuid: string;
  pageAlias: string;
  framePath: string[];
};

export type ActionInContext = {
  frame: FrameDescription;
  description?: string;
  action: Action;
  startTime: number;
  endTime?: number;
};

export type SignalInContext = {
  frame: FrameDescription;
  signal: Signal;
  timestamp: number;
};
