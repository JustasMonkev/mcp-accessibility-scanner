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

import { z } from 'zod';
import { defineTabTool } from '@/tools/tool';

const dialogAlreadyClosedMessage = /no dialog is showing|dialog which is already handled/i;

export default [
  defineTabTool({
    capability: 'core',
    clearsModalState: 'dialog',
    schema: {
      name: 'browser_handle_dialog', title: 'Handle a dialog', description: 'Handle a dialog', type: 'destructive',
      inputSchema: z.object({
        accept: z.boolean().describe('Whether to accept the dialog.'),
        promptText: z.string().optional().describe('The text of the prompt in case of a prompt dialog.'),
      }),
    },
    handle: async (tab, params, response) => {
      response.setIncludeSnapshot();
      const dialogState = tab.modalStates().find(state => state.type === 'dialog');
      if (!dialogState)
        throw new Error('No dialog visible');
      tab.clearModalState(dialogState);
      await tab.waitForCompletionWithModalOpen(async () => {
        try {
          await (params.accept ? dialogState.dialog.accept(params.promptText) : dialogState.dialog.dismiss());
        } catch (error) {
          if (!(error instanceof Error) || !dialogAlreadyClosedMessage.test(error.message))
            throw error;
          response.addResult('The dialog was already closed out of band; cleared its leftover state.');
        }
      });
    },
  }),
];
