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

import { Recorder } from './recorder';

import type { InjectedScript } from '../injectedScript';
import type { RecorderDelegate } from './recorder';
import type * as actions from '@recorder/actions';
import type { ElementInfo, Mode, OverlayState, UIState } from '@recorder/recorderTypes';

interface Embedder {
  __pw_recorderPerformAction(action: actions.PerformOnRecordAction): Promise<void>;
  __pw_recorderRecordAction(action: actions.Action): Promise<void>;
  __pw_recorderState(): Promise<UIState>;
  __pw_recorderElementPicked(element: { selector: string, ariaSnapshot?: string }): Promise<void>;
  __pw_recorderSetMode(mode: Mode): Promise<void>;
  __pw_recorderSetOverlayState(state: OverlayState): Promise<void>;
  __pw_refreshOverlay(): void;
  __pw_uninstall(): void;
}

export class PollingRecorder implements RecorderDelegate {
  private _recorder: Recorder;
  private _embedder: Embedder;
  private _pollRecorderModeTimer: number | undefined;
  private _lastStateJSON: string | undefined;
  private _answerTimer: number | undefined;
  private _uninstalled = false;
  private _lost = false;

  constructor(injectedScript: InjectedScript) {
    this._recorder = new Recorder(injectedScript);
    this._embedder = injectedScript.window as any;

    injectedScript.onGlobalListenersRemoved.add(() => this._recorder.installListeners());

    const refreshOverlay = () => {
      this._lastStateJSON = undefined;
      this._pollRecorderMode().catch(e => console.log(e)); // eslint-disable-line no-console
    };
    const uninstall = () => {
      this._uninstalled = true;
      this._recorder.uninstall();
    };
    this._embedder.__pw_refreshOverlay = refreshOverlay;
    this._embedder.__pw_uninstall = uninstall;
    // A recorder the extension left behind when it stopped would record everything twice.
    // It lives in another world, so only the document is shared.
    const { document } = injectedScript;
    document.dispatchEvent(new CustomEvent('__pw_recorder_replaced'));
    document.addEventListener('__pw_recorder_replaced', uninstall, { once: true });
    refreshOverlay();
  }

  private async _pollRecorderMode() {
    if (this._uninstalled)
      return;
    const pollPeriod = 1000;
    if (this._pollRecorderModeTimer)
      this._recorder.injectedScript.utils.builtins.clearTimeout(this._pollRecorderModeTimer);
    this._waitForAnswer();
    const state = await this._embedder.__pw_recorderState().catch(() => null);
    if (this._uninstalled)
      return;
    if (state) {
      this._recorder.injectedScript.utils.builtins.clearTimeout(this._answerTimer);
      this._answerTimer = undefined;
      if (this._lost) {
        this._lost = false;
        this._recorder.installListeners();
      }
    } else {
      this._pollRecorderModeTimer = this._recorder.injectedScript.utils.builtins.setTimeout(() => this._pollRecorderMode(), pollPeriod);
      return;
    }

    const stringifiedState = JSON.stringify(state);
    if (this._lastStateJSON !== stringifiedState) {
      this._lastStateJSON = stringifiedState;
      const win = this._recorder.document.defaultView!;
      if (win.top !== win) {
        // Only show action point in the main frame, since it is relative to the page's viewport.
        // Otherwise we'll see multiple action points at different locations.
        state.actionPoint = undefined;
      }
      this._recorder.setUIState(state, this);
    }

    this._pollRecorderModeTimer = this._recorder.injectedScript.utils.builtins.setTimeout(() => this._pollRecorderMode(), pollPeriod);
  }

  // When the extension stops or loses the tab, a request is never answered, and the page would stay blocked.
  // Count short waits: a page that was blocked itself, by a dialog say, gets the answer after the first one.
  private _waitForAnswer() {
    if (this._answerTimer)
      return;
    const { setTimeout } = this._recorder.injectedScript.utils.builtins;
    let waits = 0;
    const wait = () => {
      if (++waits < 4) {
        this._answerTimer = setTimeout(wait, 1000);
        return;
      }
      if (this._uninstalled)
        return;
      // A late answer installs the recorder again.
      this._lost = true;
      this._lastStateJSON = undefined;
      this._recorder.setUIState({ ...this._recorder.state, mode: 'none', actionPoint: undefined, actionSelector: undefined, ariaTemplate: undefined }, this);
      this._recorder.uninstall();
    };
    this._answerTimer = setTimeout(wait, 1000);
  }

  async performAction(action: actions.PerformOnRecordAction) {
    await this._embedder.__pw_recorderPerformAction(action);
  }

  async recordAction(action: actions.Action): Promise<void> {
    await this._embedder.__pw_recorderRecordAction(action);
  }

  async elementPicked(elementInfo: ElementInfo): Promise<void> {
    await this._embedder.__pw_recorderElementPicked(elementInfo);
  }

  async setMode(mode: Mode): Promise<void> {
    await this._embedder.__pw_recorderSetMode(mode);
  }

  async setOverlayState(state: OverlayState): Promise<void> {
    await this._embedder.__pw_recorderSetOverlayState(state);
  }
}

export default PollingRecorder;
