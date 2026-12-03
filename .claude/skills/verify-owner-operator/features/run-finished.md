# Run-finished wakes

A delegated run wakes the schedule it names at launch. See [Waking an outside caller](../../../../docs/scheduler.md#waking-an-outside-caller) for the launch and schedule contract.

## Sub-features

- `caller-isolation` checks that two runs that share an origin each reach their own schedule. A targeted run without an origin also wakes its schedule. An untargeted run sends no wake.

## How to get to it (user POV)

Create a run-finished schedule for each caller. At launch, pass the caller's schedule ID as `--wake-schedule`.

## Driving it with verify-oo

Run the checkout target with an installed role harness. The check creates two schedules that capture the trigger context through `/bin/cat`, then records the expected and actual run IDs in `run-finished.json`.

## Gotchas

The check waits for the untargeted run to finish before launching the targeted runs. It compares the exact run IDs delivered to each schedule.
