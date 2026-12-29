/**
 * The recovery code's screens in the sign-in window (two doors PR 2). DOM glue only; the rules are in code-door.ts.
 *
 * `code-make`: show the code -> keep it (Save to passwords where the browser has the API, Copy, the kit) -> enter it
 * back -> the door's keys go to the opener -> Done. On Safari and Firefox there is no save API: the person entering the
 * code into the real password form, then the page moving on (the Done link), is what lets the browser offer to save
 * it (plan check Q4). So the window stays open after its answer until Done, and never says "saved".
 * `code-recover`: enter the code (typed, pasted or filled) -> the door's keys and the username as a hint.
 *
 * Never here: a passkey ceremony, the RP ID, or the code in anything but this page and the person's own save.
 */
import type { PasskeyWindowCodeResult, PasskeyWindowRequest } from "@woco/shared/auth/passkey-window-protocol";
import {
  RECOVERY_CODE_ENTRY_NAME,
  RECOVERY_CODE_USE_LABEL,
  accountHint,
  codeResult,
  entryProblemLine,
  makeCode,
  readEntry,
  recoveryKitText,
  type MadeCode,
} from "./code-door";

export interface CodeScreenDeps {
  el(id: string): HTMLElement;
  /** Set the title and the line under it. */
  say(text: string, title?: string): void;
  /** Answer the opener; false when the window has already answered or been cancelled (then nothing was sent). */
  answer(result: PasskeyWindowCodeResult): boolean;
  /** Point the kit link at an in-memory plain-text file holding `text` (the window's one pointed link). */
  pointKit(text: string): void;
  /** The browser's password save, where it has one (Chrome, Edge): `navigator.credentials.store(PasswordCredential)`. */
  savePassword: ((id: string, password: string, name: string) => Promise<unknown>) | null;
  copy: ((text: string) => Promise<void>) | null;
  /** Today, as the kit's "Made" line shows it. */
  today(): string;
  /** After the answer for code-recover: close, or say how to get back. */
  finish(text: string): void;
}

const input = (deps: CodeScreenDeps, id: string) => deps.el(id) as HTMLInputElement;

function showEntry(deps: CodeScreenDeps, account: string, editable: boolean): void {
  const user = input(deps, "user");
  const pass = input(deps, "pass");
  user.value = account;
  user.readOnly = !editable;
  pass.value = "";
  pass.type = "password";
  deps.el("reveal").textContent = "Show";
  deps.el("entryline").textContent = "";
  deps.el("entry").hidden = false;
  pass.focus();
}

function wireReveal(deps: CodeScreenDeps): void {
  const pass = input(deps, "pass");
  deps.el("reveal").onclick = () => {
    const shown = pass.type === "password";
    pass.type = shown ? "text" : "password";
    deps.el("reveal").textContent = shown ? "Hide" : "Show";
  };
}

/** code-make. `req.account` and `req.first` were checked by the protocol. */
export function startCodeMake(req: PasskeyWindowRequest, deps: CodeScreenDeps): void {
  const account = req.account!;
  let made: MadeCode | null = makeCode();
  const code = made.code;
  deps.pointKit(recoveryKitText(code, account, deps.today()));

  const show = () => {
    deps.el("entry").hidden = true;
    deps.el("show").hidden = false;
    deps.say(
      "If your passkey ever stops working, this code gets you back into your account. WoCo never sees it and keeps no copy, so keep it somewhere safe.",
      "Your recovery code",
    );
    deps.el("codetext").textContent = code;
    // Decision 4: attendees save to passwords first, organisers download the kit first. One filled button a screen:
    // the first way to keep it, or Continue where entering the code IS the way (no save API: Safari, Firefox).
    const kitFirst = req.first === "kit";
    deps.el("save").hidden = deps.savePassword === null;
    deps.el("kit").hidden = false;
    deps.el("show").className = kitFirst ? "kit-first" : "";
    deps.el("next").className = kitFirst || deps.savePassword ? "quiet" : "";
    deps.el("keepline").textContent = kitFirst
      ? "Download your recovery kit and keep it somewhere safe. You can also save the code to your passwords."
      : deps.savePassword
        ? "Save it to your passwords, or download your recovery kit."
        : "On the next screen, enter it once to check it: your browser may then offer to save it to your passwords. You can also download your recovery kit.";
    deps.el("next").hidden = false;
  };

  deps.el("save").onclick = () => {
    if (!deps.savePassword) return;
    deps.savePassword(account, code, RECOVERY_CODE_ENTRY_NAME).then(
      () => (deps.el("keepline").textContent = "If your browser asked, choose Save. Then tap Continue to check your code."),
      () => (deps.el("keepline").textContent = "Your browser didn't save it. Copy it or download your recovery kit instead."),
    );
  };
  deps.el("copy").onclick = () => {
    if (!deps.copy) return;
    deps.copy(code).then(
      () => (deps.el("copy").textContent = "Copied"),
      () => (deps.el("copy").textContent = "Copy didn't work - select the code instead"),
    );
  };
  deps.el("next").onclick = () => {
    deps.el("show").hidden = true;
    deps.el("next").hidden = true;
    deps.say("Enter your recovery code to check you have it. If your browser offers to save it, choose Save.", "Check your code");
    deps.el("back").hidden = false;
    showEntry(deps, account, false);
  };
  deps.el("back").onclick = () => {
    deps.el("back").hidden = true;
    show();
  };
  wireReveal(deps);
  deps.el("entry").addEventListener("submit", (ev) => {
    ev.preventDefault();
    if (!made) return;
    const pass = input(deps, "pass");
    const entry = readEntry(pass.value, made.bytes);
    if (!entry.ok) {
      deps.el("entryline").textContent = entryProblemLine(entry.problem);
      return;
    }
    made.bytes.fill(0);
    made = null;
    const result = codeResult(entry.bytes);
    const sent = deps.answer(result);
    for (const k of Object.values(result.keys)) k.fill(0);
    if (!sent) return;
    deps.el("check").hidden = true;
    deps.el("back").hidden = true;
    deps.el("cancel").hidden = true;
    deps.el("entryline").textContent = "";
    // The field keeps the code (it is what Safari and Firefox save), masked again; the shown copy has no use now.
    pass.readOnly = true;
    pass.type = "password";
    deps.el("reveal").textContent = "Show";
    deps.el("codetext").textContent = "";
    // On Safari and Firefox the save offer may come only once the page moves on, after Done: this line holds for both
    // orders (Fable PR 2 R3), and still claims nothing.
    deps.say(
      "Your browser may offer to save your code, now or when you tap Done: choose Save. If you haven't kept it another way yet, tap Show and do that first. Then tap Done.",
      "Your code is checked",
    );
    deps.el("done").hidden = false;
  });
  show();
}

/** code-recover. `req.account`, when present, was checked by the protocol. */
export function startCodeRecover(req: PasskeyWindowRequest, deps: CodeScreenDeps): void {
  // One answer only: the window's answer() refuses a second one, and a refused answer ends here, below.
  wireReveal(deps);
  deps.el("entry").addEventListener("submit", (ev) => {
    ev.preventDefault();
    const entry = readEntry(input(deps, "pass").value);
    if (!entry.ok) {
      deps.el("entryline").textContent = entryProblemLine(entry.problem);
      return;
    }
    const result = codeResult(entry.bytes, accountHint(input(deps, "user").value));
    const sent = deps.answer(result);
    for (const k of Object.values(result.keys)) k.fill(0);
    input(deps, "pass").value = "";
    if (!sent) return;
    deps.el("entry").hidden = true;
    deps.finish("Go back to the WoCo tab to carry on.");
  });
  deps.say("Enter your recovery code to get back into your account.", RECOVERY_CODE_USE_LABEL);
  showEntry(deps, req.account ?? "", true);
}
