package io.github.ccch1mneyyy.dsh_app.phone

import java.time.ZoneId
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Test

class PhoneAppsIdentityTest {
    @Test fun theOfficialInstallIsNotListed() {
        assertVisibleApps("io.github.ccch1mneyyy.dsh_app")
    }

    @Test fun theSideInstallIsNotListed() {
        assertVisibleApps("io.github.ccch1mneyyy.dsh_app.test")
    }

    @Test fun theRunInstallIsNotListed() {
        assertVisibleApps("io.github.ccch1mneyyy.dsh_app.run")
    }

    @Test fun aQueryCannotBringBackTheCurrentInstall() {
        withCore("io.github.ccch1mneyyy.dsh_app.test") { core ->
            val result = core.call(PhoneToolCatalog.APPS, mapOf("query" to "DSH Go"))
            assertFalse(result.text, result.isError)
            assertEquals("没有找到名称或包名含「DSH Go」的应用。", result.text)
        }
    }

    @Test fun aDifferentPackageWithTheSamePrefixIsStillSearchable() {
        withCore("io.github.ccch1mneyyy.dsh_app.test") { core ->
            val result = core.call(PhoneToolCatalog.APPS,
                mapOf("query" to "io.github.ccch1mneyyy.dsh_app.test"))
            assertFalse(result.text, result.isError)
            assertEquals(listOf(
                "匹配「io.github.ccch1mneyyy.dsh_app.test」的应用 1 个（名称 · 包名）：",
                "Alpha · io.github.ccch1mneyyy.dsh_app.test.reader",
            ), result.text.lines())
        }
    }

    private fun assertVisibleApps(installedPackage: String) {
        withCore(installedPackage) { core ->
            val result = core.call(PhoneToolCatalog.APPS, emptyMap())
            assertFalse(result.text, result.isError)
            assertEquals(listOf(
                "共 2 个应用（名称 · 包名）：",
                "Alpha · $installedPackage.reader",
                "Zulu · org.example.notes",
            ), result.text.lines())
        }
    }

    private fun withCore(installedId: String, check: (PhoneCore) -> Unit) {
        val listed = mutableListOf(
            AppEntry("Zulu", PhoneAppIdentity("org.example.notes", 11004)),
            AppEntry("DSH Go", PhoneAppIdentity("io.github.ccch1mneyyy.dsh_app", 11001)),
            AppEntry("Alpha", PhoneAppIdentity("$installedId.reader", 11003)),
        )
        if (installedId != "io.github.ccch1mneyyy.dsh_app") {
            listed += AppEntry("DSH Go Side", PhoneAppIdentity(installedId, 11002))
        }
        val system = object : SystemApi {
            override fun apps() = listed
            override fun isInstalled(pkg: String): Boolean = error("unexpected isInstalled")
            override fun prepareLaunch(app: AppEntry): Either<String, SystemLaunch> = error("unexpected launch")
            override fun prepareUrl(url: String): Either<String, SystemLaunch> = error("unexpected URL")
            override fun prepareIntent(spec: IntentSpec, selectedApp: AppEntry?): Either<String, SystemLaunch> =
                error("unexpected intent")
            override fun launch(plan: SystemLaunch, dispatch: PhoneTasks.SystemDispatch): SysResult =
                error("unexpected dispatch")
            override fun notify(title: String, text: String): SysResult = error("unexpected notification")
            override fun clipboardSet(text: String): SysResult = error("unexpected clipboard write")
            override fun clipboardGet(): SysResult = error("unexpected clipboard read")
        }
        val env = object : PhoneEnv {
            override val installedPackage = installedId
            override fun enabled() = true
            override fun policies() = PhonePolicies()
            override fun isLocked() = false
            override fun gate(): UserGate? = null
            override fun driver(screen: PhoneScreen): PhoneDriver? = null
            override fun a11yState() = A11yState.DISABLED
            override fun backgroundUnavailable() = "unavailable"
            override fun system() = system
            override fun zone() = ZoneId.of("UTC")
            override fun notifyFix(kind: String) = error("unexpected notification")
            override fun sleep(ms: Long) = error("unexpected sleep")
        }
        val core = PhoneCore(env, PhoneTasks(), ActionLog())
        try {
            check(core)
        } finally {
            core.worker.shutdown()
        }
    }
}
