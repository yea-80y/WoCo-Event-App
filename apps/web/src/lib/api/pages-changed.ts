/**
 * Heard after an event, or a website's list of events, has changed, so the published pages that show
 * it can be published again (creator/pages). Only a hook: a website carries none of that code.
 */
let heard = () => {};

export const onPagesChanged = (fn: () => void): void => { heard = fn; };
export const pagesChanged = (): void => heard();
