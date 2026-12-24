import { describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';
import { isEndpointInScopeMode } from '../src/auth.js';
import { TOOL_CATEGORIES } from '../src/tool-categories.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const endpoints: Array<{
  toolName: string;
  pathPattern: string;
  scopes?: string[];
  workScopes?: string[];
  appScopes?: string[] | string[][];
}> = JSON.parse(readFileSync(path.join(__dirname, '..', 'src', 'endpoints.json'), 'utf8'));

// Mail, calendar and contacts for named mailboxes, the set an app-only agent identity needs
// once Exchange RBAC for Applications limits it to those mailboxes.
const APP_MODE_MAILBOX_TOOLS = [
  'list-shared-mailbox-messages',
  'get-shared-mailbox-message',
  'create-shared-mailbox-draft',
  'update-shared-mailbox-message',
  'send-shared-mailbox-draft',
  'list-shared-mailbox-attachments',
  'get-shared-mailbox-attachment-content',
  'get-shared-calendar-view',
  'list-shared-mailbox-contacts',
  'get-shared-mailbox-contact',
  'create-shared-mailbox-contact',
  'update-shared-mailbox-contact',
  'list-shared-mailbox-contact-folders',
  'get-shared-mailbox-settings',
  'cancel-shared-calendar-event',
  'list-user-drives',
  'list-user-todo-lists',
  'list-user-todo-tasks',
];

describe('app mode mailbox tools', () => {
  const work = new RegExp(TOOL_CATEGORIES.work.pattern.source, 'i');

  it.each(APP_MODE_MAILBOX_TOOLS)('%s is offered in app mode under the work preset', (name) => {
    const endpoint = endpoints.find((e) => e.toolName === name);
    expect(endpoint, name).toBeDefined();
    expect(endpoint!.pathPattern.startsWith('/users/{user-id}/')).toBe(true);
    expect(isEndpointInScopeMode(endpoint, 'app')).toBe(true);
    expect(work.test(name)).toBe(true);
  });

  it('the contacts tools stay out of personal mode', () => {
    const endpoint = endpoints.find((e) => e.toolName === 'list-shared-mailbox-contacts');
    expect(isEndpointInScopeMode(endpoint, 'personal')).toBe(false);
  });
});
