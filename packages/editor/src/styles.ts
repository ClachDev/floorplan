import { css } from "lit";

export const styles = css`
  :host {
    --fe-bg: #fafaf8;
    --fe-panel: #ffffff;
    --fe-line: #d9d9d4;
    --fe-text: #1a1a1a;
    --fe-muted: #6b6b66;
    --fe-ok: #111111;
    --fe-uncertain: #1d6fd8;
    --fe-strained: #d1242f;
    --fe-wall: #c9c7c0;
    --fe-room: #ffffff;
    --fe-select: #e8590c;
    --fe-sketch: #b35c00;
    --fe-accent: #1d6fd8;
    --fe-loop: #f2c94c;
    --fe-segment: #16a34a;
    --fe-select-wall: #f0a37a;
    display: block;
    position: relative;
    height: 100%;
    min-height: 320px;
    color: var(--fe-text);
    background: var(--fe-bg);
    font: 13px/1.35 system-ui, -apple-system, "Segoe UI", sans-serif;
    -webkit-tap-highlight-color: transparent;
  }
  @media (prefers-color-scheme: dark) {
    :host {
      --fe-bg: #17181a;
      --fe-panel: #1f2023;
      --fe-line: #3a3b3f;
      --fe-text: #ececea;
      --fe-muted: #9a9a95;
      --fe-ok: #f2f2f0;
      --fe-uncertain: #5aa2ff;
      --fe-strained: #ff6b6b;
      --fe-wall: #55565b;
      --fe-room: #232428;
      --fe-sketch: #f0a040;
      --fe-loop: #8a6d1a;
      --fe-select-wall: #a85a33;
    }
  }
  * {
    box-sizing: border-box;
  }
  .root {
    display: grid;
    grid-template-rows: auto 1fr auto;
    grid-template-columns: 1fr 320px;
    height: 100%;
  }
  .root.narrow {
    grid-template-columns: 1fr;
    grid-template-rows: auto minmax(220px, 1fr) minmax(160px, 42%) auto;
  }
  .toolbar {
    grid-column: 1 / -1;
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
    align-items: center;
    padding: 6px 8px;
    border-bottom: 1px solid var(--fe-line);
    background: var(--fe-panel);
  }
  .toolbar .sep {
    width: 1px;
    align-self: stretch;
    background: var(--fe-line);
    margin: 0 4px;
  }
  button,
  select,
  input {
    font: inherit;
    color: inherit;
  }
  button {
    min-height: 30px;
    padding: 3px 9px;
    border: 1px solid var(--fe-line);
    border-radius: 6px;
    background: var(--fe-panel);
    cursor: pointer;
  }
  button:disabled {
    opacity: 0.4;
    cursor: default;
  }
  button.on {
    background: var(--fe-accent);
    border-color: var(--fe-accent);
    color: #fff;
  }
  .narrow button,
  .narrow select,
  .narrow input,
  .narrow .reading {
    min-height: 44px;
    min-width: 44px;
  }
  input,
  select {
    min-height: 30px;
    padding: 3px 6px;
    border: 1px solid var(--fe-line);
    border-radius: 6px;
    background: var(--fe-bg);
  }
  input[type="number"],
  input.num {
    width: 7em;
  }
  .plan {
    position: relative;
    overflow: hidden;
    touch-action: none;
    user-select: none;
    background: var(--fe-bg);
    min-height: 0;
  }
  svg.canvas {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    display: block;
  }
  .side {
    border-left: 1px solid var(--fe-line);
    background: var(--fe-panel);
    overflow: auto;
    min-height: 0;
  }
  .narrow .side {
    border-left: 0;
    border-top: 1px solid var(--fe-line);
  }
  .tabs {
    flex-wrap: wrap;
    display: flex;
    gap: 2px;
    padding: 6px 6px 0;
    border-bottom: 1px solid var(--fe-line);
    position: sticky;
    top: 0;
    background: var(--fe-panel);
    z-index: 1;
  }
  .tabs button {
    border-bottom-left-radius: 0;
    border-bottom-right-radius: 0;
    border-bottom: 0;
  }
  .panel {
    padding: 10px;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .panel h3 {
    margin: 4px 0 0;
    font-size: 13px;
  }
  .row {
    display: flex;
    gap: 6px;
    align-items: center;
    flex-wrap: wrap;
  }
  .row label {
    min-width: 5.5em;
    color: var(--fe-muted);
  }
  .muted {
    color: var(--fe-muted);
  }
  label.check {
    display: inline-flex;
    gap: 4px;
    align-items: center;
    color: inherit;
    min-width: 0;
  }
  .image {
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding-bottom: 6px;
    border-bottom: 1px solid var(--fe-line);
  }
  .status {
    grid-column: 1 / -1;
    display: flex;
    gap: 14px;
    flex-wrap: wrap;
    padding: 4px 8px;
    border-top: 1px solid var(--fe-line);
    background: var(--fe-panel);
    color: var(--fe-muted);
    font-size: 12px;
  }
  .error {
    color: var(--fe-strained);
  }
  .message {
    position: absolute;
    left: 50%;
    top: 10px;
    transform: translateX(-50%);
    max-width: 90%;
    padding: 6px 12px;
    border-radius: 6px;
    background: var(--fe-strained);
    color: #fff;
    z-index: 3;
  }
  table {
    border-collapse: collapse;
    width: 100%;
  }
  td,
  th {
    padding: 3px 4px;
    border-bottom: 1px solid var(--fe-line);
    text-align: left;
    vertical-align: middle;
  }
  td input {
    width: 5.5em;
  }
  .readings {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .reading {
    display: flex;
    flex-direction: column;
    align-items: stretch;
    gap: 2px;
    width: 100%;
    text-align: left;
    padding: 8px 10px;
  }
  .reading.active {
    border-color: var(--fe-select);
    box-shadow: inset 0 0 0 1px var(--fe-select);
  }
  .reading .what {
    font-weight: 600;
  }
  .sheet {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 10px;
    border: 1px solid var(--fe-select);
    border-radius: 8px;
  }
  .sheet input {
    font-size: 20px;
    width: 100%;
    min-height: 48px;
  }
  .chips {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }
  .popover {
    position: absolute;
    z-index: 4;
    top: 46px;
    left: 8px;
    padding: 10px;
    display: flex;
    flex-direction: column;
    gap: 6px;
    background: var(--fe-panel);
    border: 1px solid var(--fe-line);
    border-radius: 8px;
    box-shadow: 0 6px 24px rgb(0 0 0 / 0.18);
  }
  .narrow-head {
    display: flex;
    gap: 6px;
    align-items: center;
    padding: 6px 8px;
    border-bottom: 1px solid var(--fe-line);
    background: var(--fe-panel);
  }
  .narrow-head .grow {
    flex: 1;
    color: var(--fe-muted);
    font-size: 12px;
  }
`;
