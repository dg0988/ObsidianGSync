export const Platform = { isAndroidApp: true };
export class TFile {}
export const requestUrl = (options: unknown) => (globalThis as any).requestUrlMock(options);
export class Notice {}

/** A text box, toggle, dropdown or button in a settings tab. Remembers its label and click handler. */
export class FakeControl {
  inputEl = {};
  text = '';
  click: () => unknown = () => undefined;
  setValue() { return this; }
  setPlaceholder() { return this; }
  addOption() { return this; }
  onChange() { return this; }
  setCta() { return this; }
  setIcon() { return this; }
  setTooltip() { return this; }
  setDisabled() { return this; }
  setButtonText(text: string) { this.text = text; return this; }
  onClick(click: () => unknown) { this.click = click; return this; }
}

type Build = (control: FakeControl) => unknown;

/** One row of a settings tab. Adds itself to its container's rows. */
export class Setting {
  name = '';
  buttons: FakeControl[] = [];
  constructor(container: { rows: Setting[] }) { container.rows.push(this); }
  setName(name: string) { this.name = name; return this; }
  setDesc() { return this; }
  setHeading() { return this; }
  addText(build: Build) { build(new FakeControl()); return this; }
  addTextArea(build: Build) { build(new FakeControl()); return this; }
  addToggle(build: Build) { build(new FakeControl()); return this; }
  addDropdown(build: Build) { build(new FakeControl()); return this; }
  addExtraButton(build: Build) { build(new FakeControl()); return this; }
  addButton(build: Build) {
    const button = new FakeControl();
    build(button);
    this.buttons.push(button);
    return this;
  }
}

export class PluginSettingTab {
  containerEl = {
    rows: [] as Setting[],
    empty() { this.rows = []; },
  };
}
