/**
 * State of one browser capture or tracer handle: `disabled` once its relay answers 404,
 * `closed` after `teardown`. Both are final for that handle; a 429 only pauses an `active` one.
 */
export type BrowserHandleState = 'active' | 'disabled' | 'closed'
