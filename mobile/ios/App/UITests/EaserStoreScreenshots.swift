import XCTest

/// App Store screenshots of the real Easer app, taken on the 6.9-inch simulator by
/// the easer-screenshots workflow in codemagic.yaml, in English and in Spanish.
/// The screenshot build (screenshots.yml, SCREENSHOT_FIXTURES) answers the app's
/// requests from Screenshots/screenshot-fixtures.json, so the app opens signed in
/// with sample jobs: no account, no password and no live data. Each PNG goes to
/// SIMULATOR_HOST_HOME/aae-screens/<lang>; scripts/app-store-frames.py lays out
/// each frame from store-captions.json beside this file.
final class EaserStoreScreenshots: XCTestCase {
    private var app: XCUIApplication!
    private var language = "en"

    /// The app's own words for what this test taps, in Spanish
    /// (mobile/ios/Localization/es.json; scripts/test-ios-spanish.mjs keeps them equal).
    private static let spanish: [String: String] = [
        "Today": "Hoy",
        "Jobs": "Trabajos",
        "Earnings": "Ganancias",
        "Account": "Cuenta",
        "Turn on": "Activar",
        "Work preferences": "Preferencias de trabajo",
        "Refer a pro": "Recomienda a un profesional",
    ]

    private func t(_ english: String) -> String {
        language == "es" ? (Self.spanish[english] ?? english) : english
    }

    override func setUp() {
        continueAfterFailure = true
    }

    func testCaptureEnglish() {
        capture(language: "en")
    }

    func testCaptureSpanish() {
        capture(language: "es")
    }

    private func capture(language: String) {
        self.language = language
        app = XCUIApplication()
        app.launchArguments += ["-AppleLanguages", "(\(language))", "-AppleLocale", language == "es" ? "es_US" : "en_US"]
        app.launch()

        let today = app.tabBars.buttons[t("Today")].firstMatch
        XCTAssertTrue(today.waitForExistence(timeout: 30), "the app opens on Today")
        sleep(3)
        // A new simulator has never been asked about notifications; allow them so
        // Today shows the work, not the reminder to turn them on.
        let turnOn = app.buttons[t("Turn on")].firstMatch
        if turnOn.waitForExistence(timeout: 3) {
            turnOn.tap()
            let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
            for label in ["Allow", "Permitir"] {
                let allow = springboard.buttons[label].firstMatch
                if allow.waitForExistence(timeout: 4) { allow.tap(); break }
            }
            sleep(2)
        }
        save("01-today")

        // The offer, with its pay, before accepting.
        let offer = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "Mounting & Hanging")).firstMatch
        if offer.waitForExistence(timeout: 10) {
            offer.tap()
            // The first map of a run needs a few seconds to draw its tiles.
            sleep(8)
            save("02-offer")
            app.navigationBars.buttons.element(boundBy: 0).tap()
            sleep(1)
        }

        // An accepted job's detail, from the Jobs list.
        app.tabBars.buttons[t("Jobs")].firstMatch.tap()
        sleep(3)
        let rows = app.collectionViews.cells
        if rows.count > 1 {
            rows.element(boundBy: 1).tap()
            sleep(4)
            save("03-job")
            app.navigationBars.buttons.element(boundBy: 0).tap()
            sleep(1)
        }

        app.tabBars.buttons[t("Earnings")].firstMatch.tap()
        sleep(3)
        save("04-earnings")

        app.tabBars.buttons[t("Account")].firstMatch.tap()
        sleep(2)
        let preferences = app.buttons[t("Work preferences")].firstMatch
        if preferences.waitForExistence(timeout: 5) {
            preferences.tap()
            sleep(3)
            save("05-job-area")
            app.navigationBars.buttons.element(boundBy: 0).tap()
            sleep(1)
        }
        let refer = app.buttons[t("Refer a pro")].firstMatch
        if refer.waitForExistence(timeout: 5) {
            refer.tap()
            sleep(3)
            save("06-refer")
        }
        app.terminate()
    }

    private func save(_ name: String) {
        let png = XCUIScreen.main.screenshot().pngRepresentation
        let attachment = XCTAttachment(data: png, uniformTypeIdentifier: "public.png")
        attachment.name = "\(language)-\(name)"
        attachment.lifetime = .keepAlways
        add(attachment)
        guard let host = ProcessInfo.processInfo.environment["SIMULATOR_HOST_HOME"] else { return }
        let dir = URL(fileURLWithPath: host).appendingPathComponent("aae-screens").appendingPathComponent(language)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        try? png.write(to: dir.appendingPathComponent(name + ".png"))
    }
}
