# Run-finished wakes

Two outside callers that share `grok-bot` can each wake their own schedule when a delegated run ends. See [Waking an outside caller](../../../../docs/scheduler.md#waking-an-outside-caller) for the launch and schedule contract.

## Sub-features

- `caller-isolation` checks that each targeted run reaches only its own schedule and a legacy run still reaches both schedules by origin.

## How to get to it (user POV)

Create a run-finished schedule for each caller. At launch, pass the caller's schedule ID as `--wake-schedule`.

## Driving it with verify-oo

Run the checkout target with an installed role harness. The check creates two schedules that capture the trigger context through `/bin/cat`, then records the expected and actual run IDs in `run-finished.json`.

## Gotchas

The check waits for both targeted runs to reach terminal status before launching the legacy run. Delivery of the legacy wake shows both schedules have processed their earlier matches.
