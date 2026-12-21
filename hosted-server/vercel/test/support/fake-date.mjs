/**
 * Test-only preload (0.9.59 I6): pins the wall clock to FAKE_NOW (an ISO date-time) so date-dependent
 * output can be checked on a chosen day, e.g. FAKE_NOW=2027-01-21T00:00:00Z
 *   NODE_OPTIONS="--import=<abs path>/fake-date.mjs".
 * Only Date changes: the clock starts at FAKE_NOW and keeps moving (offset), so elapsed-time code,
 * timers and performance.now() behave normally. Unset FAKE_NOW = no-op. A bad value throws at start.
 */
const iso = process.env.FAKE_NOW;
if (iso) {
  const target = Date.parse(iso);
  if (Number.isNaN(target)) throw new Error(`fake-date: FAKE_NOW is not a date: ${JSON.stringify(iso)}`);
  const RealDate = Date;
  const offset = target - RealDate.now();
  class FakeDate extends RealDate {
    constructor(...args) {
      if (args.length === 0) super(RealDate.now() + offset);
      else super(...args);
    }
    static now() {
      return RealDate.now() + offset;
    }
  }
  globalThis.Date = FakeDate;
}
