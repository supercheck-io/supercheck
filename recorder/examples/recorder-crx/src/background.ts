/**
 * Copyright (c) Rui Figueira.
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

import type { Mode } from '@recorder/recorderTypes';
import type { CrxApplication } from 'playwright-crx';
import playwright, { crx, _debug, _setUnderTest, _isUnderTest as isUnderTest } from 'playwright-crx';
import type { CrxSettings } from './settings';
import { addSettingsChangedListener, defaultSettings, loadSettings } from './settings';
import { autoConnect, clearConfig } from './supercheck/config';
import { assertSourceTab } from './supercheck/recorded-code';
import type { RecordingContextPayload } from './supercheck/message-security';

type StoredRecordingContext = RecordingContextPayload & {
  sourceTabId?: number;
  sourceOrigin?: string;
  startedAt?: number;
  pendingStart?: boolean;
};

type CrxMode = Mode | 'detached';

const stoppedModes: CrxMode[] = ['none', 'standby', 'detached'];
const recordingModes: CrxMode[] = ['recording', 'recording-inspecting', 'assertingText', 'assertingVisibility', 'assertingValue', 'assertingSnapshot'];

// we must lazy initialize it
let crxAppPromise: Promise<CrxApplication> | undefined;

const attachedTabIds = new Set<number>();
let currentMode: CrxMode | 'detached' | undefined;
let settings: CrxSettings = defaultSettings;
let isAttaching = false;
// closing the recorder of the previous recording, and whether a new one is about to replace it
let closingPromise: Promise<void> | undefined;
let isRestarting = false;

// if it's in sidepanel mode, we need to open it synchronously on action click,
// so we need to fetch its value asap
const settingsInitializing = loadSettings().then(s => settings = s).catch(() => {});

addSettingsChangedListener(newSettings => {
  // A test has one test ID attribute, so a new one applies from the next recording.
  settings = newSettings;
});

let allowsIncognitoAccess = false;
const incognitoInitializing = chrome.extension.isAllowedIncognitoAccess().then(allowed => {
  allowsIncognitoAccess = allowed;
}).catch(() => {});

// Chrome can stop this script while a tab is recorded. The tab stays attached, and the next recording could not attach to it.
const leftoversDetaching = chrome.debugger.getTargets()
    .then(targets => Promise.all(targets.map(({ attached, tabId }) => attached && tabId ? chrome.debugger.detach({ tabId }).catch(() => {}) : undefined)))
    .catch(() => {});

async function changeAction(tabId: number, mode?: CrxMode | 'detached') {
  if (!mode)
    mode = attachedTabIds.has(tabId) ? currentMode : 'detached';
  else if (mode !== 'detached')
    currentMode = mode;

  // detached basically implies recorder windows was closed
  if (!mode || stoppedModes.includes(mode)) {
    await Promise.all([
      chrome.action.setTitle({ title: mode === 'none' ? 'Stopped' : 'Record', tabId }),
      chrome.action.setBadgeText({ text: '', tabId }),
    ]).catch(() => {});
    return;
  }

  const { text, title, color, bgColor } = recordingModes.includes(mode) ?
    { text: 'REC', title: 'Recording', color: 'white', bgColor: 'darkred' } :
    { text: 'INS', title: 'Inspecting', color: 'white', bgColor: 'dodgerblue' };

  await Promise.all([
    chrome.action.setTitle({ title, tabId }),
    chrome.action.setBadgeText({ text, tabId }),
    chrome.action.setBadgeTextColor({ color, tabId }),
    chrome.action.setBadgeBackgroundColor({ color: bgColor, tabId }),
  ]).catch(() => {});
}

// action state per tab is reset every time a navigation occurs
// https://bugs.chromium.org/p/chromium/issues/detail?id=1450904
chrome.tabs.onUpdated.addListener(tabId => changeAction(tabId));

async function closeRecording(crxApp: CrxApplication) {
  const restarting = isRestarting;

  // Reset side panel to empty.html to disconnect port for next recording
  await chrome.sidePanel.setOptions({ path: 'empty.html' }).catch(() => {});
  // May already be closed
  await crxApp.close().catch(() => {});

  // Clean up local state
  crxAppPromise = undefined;
  attachedTabIds.clear();
  currentMode = undefined;
  if (restarting)
    return;

  isAttaching = false;
  // A start requested from Supercheck belongs to the next recording, not to this one.
  try {
    const { recordingContext } = await chrome.storage.session.get<{ recordingContext?: StoredRecordingContext }>('recordingContext');
    if (!recordingContext?.pendingStart)
      await chrome.storage.session.remove('recordingContext');
  } catch (error) {
    // The next recording waits for this cleanup, so it must not fail with it.
    console.error('[Supercheck] Failed to clear the recording context:', error);
  }
}

// The recorder can still be open without a recorded tab (closed, or debugging canceled), or while
// Supercheck starts a new recording. It has to be gone before the next one opens.
async function closePreviousRecording(incognito: boolean) {
  const previousApp = await crx.get({ incognito });
  if (previousApp && !previousApp.recorder.isHidden()) {
    isRestarting = true;
    try {
      await previousApp.recorder.hide();
    } finally {
      isRestarting = false;
    }
  }
  // The side panel can still show a recording that ended with this script. Only a new page connects again.
  await chrome.sidePanel.setOptions({ path: 'empty.html' }).catch(() => {});
  await closingPromise;
}

async function getCrxApp(incognito: boolean) {
  await settingsInitializing;

  // Check if there's an existing app we can use
  // A test fixture owns the application lifecycle; reusing a partially
  // initialized instance can leave its recorder target already closed.
  const existingApp = isUnderTest() ? undefined : await crx.get({ incognito });

  if (existingApp) {
    if (!crxAppPromise)
      crxAppPromise = Promise.resolve(existingApp);

    return existingApp;
  }

  // Start a new app
  if (!crxAppPromise) {
    crxAppPromise = crx.start({ incognito }).then(crxApp => {
      // Close the crxApp on hide so next recording starts fresh
      crxApp.recorder.addListener('hide', () => {
        // hide can come twice, and the second close returns while the first still runs
        closingPromise = Promise.all([closingPromise, closeRecording(crxApp)]).then(() => {});
      });

      crxApp.recorder.addListener('modechanged', async ({ mode }) => {
        await Promise.all([...attachedTabIds].map(tabId => changeAction(tabId, mode)));
      });
      crxApp.addListener('attached', async ({ tabId }) => {
        attachedTabIds.add(tabId);
        await changeAction(tabId, crxApp.recorder.mode());
      });
      crxApp.addListener('detached', async tabId => {
        attachedTabIds.delete(tabId);
        // Without a tab there is nothing left to record.
        const mode = crxApp.recorder.mode();
        if (!attachedTabIds.size && (mode === 'inspecting' || recordingModes.includes(mode)))
          await crxApp.recorder.setMode('standby').catch(() => {});
        await changeAction(tabId, 'detached');
      });

      setTestIdAttributeName(settings.testIdAttributeName);
      return crxApp;
    }).catch(async error => {
      console.error('[Supercheck] Failed to start crxApp:', error);
      crxAppPromise = undefined;
      throw error;
    });
  }
  return await crxAppPromise;
}

async function attach(tab: chrome.tabs.Tab, mode?: Mode) {
  if (!tab?.id)
    return;

  const underTest = isUnderTest();
  if (underTest && attachedTabIds.has(tab.id) && !mode)
    return;

  // Prevent concurrent attach() calls
  if (isAttaching)
    return;

  isAttaching = true;

  // Open sidepanel IMMEDIATELY with user gesture: nothing may be awaited before this call,
  // so it uses the current setting (the default until the stored one has loaded).
  let panelOpened = false;
  if (!underTest && settings.sidepanel) {
    try {
      await chrome.sidePanel.open({ windowId: tab.windowId });
      panelOpened = true;
    } catch {
      // May already be open
    }
  }

  // After an MV3 cold start these resolve asynchronously; the checks below must not read the defaults.
  // A recorder that was just closed must not pass for an open one either.
  await Promise.all([settingsInitializing, incognitoInitializing, leftoversDetaching, closingPromise]);

  // if the tab is incognito, check if can be started in incognito mode.
  if (tab.incognito && !allowsIncognitoAccess) {
    isAttaching = false;
    if (panelOpened)
      await chrome.sidePanel.setOptions({ path: 'empty.html' }).catch(() => {});
    throw new Error('Not authorized to launch in Incognito mode.');
  }

  const sidepanel = !underTest && settings.sidepanel;

  // ensure one attachment at a time
  chrome.action.disable();

  try {
    // Check for pending recording context from Supercheck
    const { recordingContext } = await chrome.storage.session.get<{ recordingContext?: StoredRecordingContext }>('recordingContext');
    let targetUrl = 'about:blank';

    // A start request older than this is stale (e.g. the user never clicked the icon).
    const pendingStart = !!recordingContext?.pendingStart && Date.now() - (recordingContext.startedAt ?? 0) < 5 * 60_000;
    if (recordingContext && pendingStart) {
      if (recordingContext.targetUrl && recordingContext.targetUrl !== 'about:blank')
        targetUrl = recordingContext.targetUrl;

    }

    // A recording is already attached: bring it forward instead of opening another blank tab.
    // A pending start from Supercheck still opens its target URL, so only reuse without one.
    // Prefer the tab the user clicked when it is part of the recording (e.g. a popup), else the newest.
    const activeTabId = underTest || pendingStart ? undefined : attachedTabIds.has(tab.id) ? tab.id : [...attachedTabIds].pop();
    if (activeTabId !== undefined) {
      const activeTab = await chrome.tabs.get(activeTabId).catch(() => undefined);
      if (activeTab) {
        await chrome.tabs.update(activeTabId, { active: true });
        await chrome.windows.update(activeTab.windowId, { focused: true }).catch(() => {});
        if (mode) {
          const { recorder } = await getCrxApp(activeTab.incognito);
          // Picking a locator must not end a running recording.
          await recorder.setMode(mode === 'inspecting' && recordingModes.includes(recorder.mode()) ? 'recording-inspecting' : mode);
        }
        return;
      }
      attachedTabIds.delete(activeTabId);
    }

    if (!underTest) {
      await closePreviousRecording(tab.incognito);
      // Still there when Chrome stopped this script during the recording it belongs to.
      // Re-read so a start request stored meanwhile is not removed with the old one.
      if (recordingContext && !recordingContext.pendingStart) {
        const { recordingContext: latest } = await chrome.storage.session.get<{ recordingContext?: StoredRecordingContext }>('recordingContext');
        if (latest?.startedAt === recordingContext.startedAt)
          await chrome.storage.session.remove('recordingContext');
      }
    }

    // Tests explicitly attach the supplied page. Interactive recordings use a
    // fresh tab so they cannot unexpectedly navigate the user's current page.
    if (!underTest) {
      const currentWindow = await chrome.windows.getCurrent();
      const newTab = await chrome.tabs.create({
        url: targetUrl,
        windowId: currentWindow.id,
        active: true
      });

      if (newTab.id) {
        tab = { ...newTab, id: newTab.id } as chrome.tabs.Tab;
        await new Promise(resolve => setTimeout(resolve, 800));
      }
    }

    // Get crxApp
    const crxApp = await getCrxApp(tab.incognito);

    // Show the recorder
    const validMode = mode ?? 'recording';

    await crxApp.recorder.show({
      mode: validMode,
      language: 'playwright-test',
      window: { type: sidepanel ? 'sidepanel' : 'popup', url: 'index.html' },
      playInIncognito: settings.playInIncognito,
    });

    await crxApp.attach(tab.id!);

    // Consume the pending start only once recording is attached, so a failed attach can be retried.
    // Re-read so a context stored meanwhile is never overwritten with the old snapshot.
    if (pendingStart) {
      const { recordingContext: latest } = await chrome.storage.session.get<{ recordingContext?: StoredRecordingContext }>('recordingContext');
      if (latest?.startedAt === recordingContext?.startedAt)
        await chrome.storage.session.set({ recordingContext: { ...latest, pendingStart: false } });
    }

    if (mode)
      await crxApp.recorder.setMode(mode);
  } catch (error) {
    console.error('[Supercheck] Error in attach:', error);
    crxAppPromise = undefined;
    attachedTabIds.clear();
    currentMode = undefined;
    if (underTest)
      throw error;
  } finally {
    isAttaching = false;
    chrome.action.enable();
  }
}

async function setTestIdAttributeName(testIdAttributeName: string) {
  playwright.selectors.setTestIdAttribute(testIdAttributeName);
}

chrome.action.onClicked.addListener(attach);

chrome.commands.onCommand.addListener(async (command, tab) => {
  if (!tab?.id)
    return;
  if (command === 'inspect')
    await attach(tab, 'inspecting');
  else if (command === 'record')
    await attach(tab, 'recording');
});

async function getStorageState() {
  const crxApp = await crxAppPromise;
  if (!crxApp)
    return;

  return await crxApp.context().storageState();
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // Handle PING from content script to verify connection
  if (message.type === 'PING') {
    sendResponse({ type: 'PONG' });
    return true;
  }

  if (message.event === 'storageStateRequested') {
    getStorageState().then(sendResponse).catch(() => {});
    return true;
  }

  // Handle STORE_RECORDING_CONTEXT
  if (message.type === 'INTERNAL_STORE_RECORDING_CONTEXT') {
    const senderTabId = sender?.tab?.id;
    const recordingContext = {
      ...message.payload,
      sourceTabId: senderTabId,
      sourceOrigin: sender.url ? new URL(sender.url).origin : undefined,
      startedAt: Date.now(),
      pendingStart: true,
    };
    chrome.storage.session.set({ recordingContext }).then(() => {
      sendResponse({ success: true });
    }).catch(error => {
      console.error('[Supercheck] Failed to store recording context:', error);
      sendResponse({ success: false, error: error.message });
    });
    return true;
  }

  // Handle CHECK_EXTENSION_STATUS
  if (message.type === 'INTERNAL_CHECK_EXTENSION_STATUS') {
    sendResponse({
      success: true,
      installed: true,
      version: chrome.runtime.getManifest().version
    });
    return true;
  }

  // Handle SEND_CODE_TO_PLAYGROUND
  if (message.type === 'INTERNAL_SEND_CODE_TO_PLAYGROUND') {
    sendCodeToPlayground(message.payload).then(() => {
      sendResponse({ success: true });
    }).catch((err: Error) => {
      console.error('[Supercheck] Failed to send code to playground:', err);
      sendResponse({ success: false, error: err.message });
    });
    return true;
  }

  // Handle AUTO_CONNECT from content script
  if (message.type === 'INTERNAL_AUTO_CONNECT') {
    autoConnect(message.payload).then(() => {
      sendResponse({ success: true });
    }).catch(error => {
      console.error('[Supercheck] Failed to save config:', error);
      sendResponse({ success: false, error: error.message });
    });
    return true;
  }

  // Handle DISCONNECT from content script
  if (message.type === 'INTERNAL_DISCONNECT') {
    clearConfig().then(({ revoked }) => {
      sendResponse({ success: true, revoked });
    }).catch(error => {
      console.error('[Supercheck] Failed to clear config:', error);
      sendResponse({ success: false, error: error.message });
    });
    return true;
  }
});


/**
 * Send recorded code back to the source Playground tab
 */
async function sendCodeToPlayground(payload: { code: string }): Promise<void> {
  // Get the recording context to find the source tab
  const result = await chrome.storage.session.get<{ recordingContext?: StoredRecordingContext }>('recordingContext');
  const context = result.recordingContext;

  if (!context?.sourceTabId)
    throw new Error('No source tab found - recording was not started from Supercheck');


  let tab: chrome.tabs.Tab;
  try {
    tab = await chrome.tabs.get(context.sourceTabId);
  } catch {
    throw new Error('Source tab was closed');
  }
  assertSourceTab(tab, context.sourceOrigin);

  // The content script only delivers to the recorded origin and reports whether the page took the code.
  const response = await chrome.tabs.sendMessage(context.sourceTabId, {
    type: 'SUPERCHECK_RECORDED_CODE',
    targetOrigin: context.sourceOrigin,
    payload: {
      code: payload.code,
      projectId: context.projectId,
      requirementId: context.requirementId,
      testName: context.testName,
    }
  }).catch(() => undefined);
  if (!response?.success)
    throw new Error(response?.error || 'Could not reach the Supercheck page. Refresh it and try again.');

  // Focus the source tab
  await chrome.tabs.update(context.sourceTabId, { active: true });

  // Clear the recording context
  await chrome.storage.session.remove('recordingContext');
}

chrome.runtime.onInstalled.addListener(details => {
  if ((globalThis as any).__crxTest)
    return;
  // Show welcome page on install only (not on update). Skip unpacked builds: the
  // browser tests load one, and its install fires before they can set __crxTest.
  if (details.reason !== chrome.runtime.OnInstalledReason.INSTALL)
    return;
  chrome.management.getSelf().then(info => {
    if (info.installType !== 'development')
      return chrome.tabs.create({ url: 'https://app.supercheck.io' });
  }).catch(() => {});

});

// for testing
Object.assign(self, { attach, setTestIdAttributeName, getCrxApp, _debug, _setUnderTest });
