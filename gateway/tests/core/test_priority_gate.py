import asyncio

import pytest

from core.idle import PriorityGate


@pytest.mark.asyncio
async def test_a_post_launch_goes_ahead_of_renders_that_asked_first():
    gate = PriorityGate()
    order: list[str] = []
    await gate.acquire()  # a launch already holds it

    async def launch(name: str, priority: int) -> None:
        async with gate.hold(priority):
            order.append(name)

    tasks = [asyncio.create_task(launch("flow-1", 1)), asyncio.create_task(launch("chatgpt", 1))]
    await asyncio.sleep(0)
    tasks.append(asyncio.create_task(launch("studio-upload", 0)))
    await asyncio.sleep(0)
    gate.release()
    await asyncio.gather(*tasks)
    assert order == ["studio-upload", "flow-1", "chatgpt"]
    assert not gate.locked()


@pytest.mark.asyncio
async def test_a_cancelled_waiter_does_not_keep_the_gate():
    gate = PriorityGate()
    await gate.acquire()
    waiter = asyncio.create_task(gate.acquire(0))
    await asyncio.sleep(0)
    waiter.cancel()
    with pytest.raises(asyncio.CancelledError):
        await waiter
    gate.release()
    assert not gate.locked()
    await asyncio.wait_for(gate.acquire(), 1)
