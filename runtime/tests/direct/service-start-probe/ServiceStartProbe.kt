package io.github.ccch1mneyyy.dsh_app.runtime

fun main(args: Array<String>) {
    val case = args.single()
    DshService.running = false
    val app = App()
    val hint = if (case == "cold-recreate" || case == "same-controller-recreate")
        RuntimeServiceRecovery.Snapshot(true, false) else null
    val controller = RuntimeController(app, hint)
    val service = DshService(controller)
    var lastResult = 0
    var consumed = 0
    fun drain() {
        while (app.pending.isNotEmpty()) {
            consumed++
            lastResult = service.onStartCommand(app.pending.removeFirst(), 0, consumed)
        }
    }
    when (case) {
        "duplicate-start", "single-start", "internal-retry" -> {
            controller.start(emptyMap())
            if (case == "duplicate-start") controller.start(emptyMap(), phoneStorage = true, visualReplies = false)
            val accepted = app.pending.size
            check(accepted == if (case == "duplicate-start") 2 else 1)
            drain()
            if (case == "internal-retry") check(controller.startProcess())
            val expected = if (case == "internal-retry") 2 else 1
            println("case=$case accepted=$accepted consumed=$consumed workerSubmissions=${controller.worker.pending.size} generations=${controller.runGen} foregrounds=${service.foregrounds}")
            check(controller.worker.pending.size == expected) { "one pending launch per live service: ${controller.worker.pending.size}" }
            check(controller.timeline.count == expected && controller.runGen == expected)
            check(service.foregrounds == accepted && service.protection.attaches == accepted)
            check(service.wakeLocks == accepted && service.networkRegistrations == accepted)
            check(lastResult == DshService.START_STICKY)
            if (case == "duplicate-start") check(controller.pendingPhoneStorage && !controller.pendingVisualReplies)
        }
        "cold-recreate", "same-controller-recreate" -> {
            // A same-process Service replacement can retain the Controller's phase; onDestroy clears running.
            if (case == "same-controller-recreate") controller.phase = RuntimeController.Phase.STARTING
            lastResult = service.onStartCommand(null, 0, 1)
            println("case=$case workerSubmissions=${controller.worker.pending.size} generations=${controller.runGen}")
            check(controller.worker.pending.size == 1 && controller.runGen == 1)
            check(controller.pendingPhoneStorage && !controller.pendingVisualReplies)
            check(lastResult == DshService.START_STICKY)
        }
        "no-recovery-hint" -> {
            lastResult = service.onStartCommand(null, 0, 1)
            check(controller.worker.pending.isEmpty())
            check(service.foregrounds == 0 && service.stopSelfCalls == 1)
            check(lastResult == DshService.START_NOT_STICKY)
            println("case=$case workerSubmissions=0 foregrounds=0")
        }
        "not-installed" -> {
            controller.installer.current = false
            controller.start(emptyMap())
            drain()
            check(controller.worker.pending.isEmpty())
            check(controller.phase == RuntimeController.Phase.ERROR)
            check(service.foregrounds == 1 && service.stoppedForegrounds == 1)
            check(service.protection.detaches == 1 && !DshService.running)
            check(lastResult == DshService.START_NOT_STICKY)
            println("case=$case workerSubmissions=0 error=${controller.error}")
        }
        else -> error("unknown case $case")
    }
}
