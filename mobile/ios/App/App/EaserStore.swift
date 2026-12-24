import Foundation
import SwiftUI
import UIKit
import UserNotifications

/// Bridges the app delegate (push token, notification taps) to the screens.
@MainActor
final class PushRelay: ObservableObject {
    static let shared = PushRelay()
    @Published var fcmToken: String?
    @Published var openJobID: String?
    /// Bumped when a job alert arrives while the app is open, so the screens reload.
    @Published var arrivals = 0

    func jobID(from userInfo: [AnyHashable: Any]) -> String? {
        if let id = userInfo["jobId"] as? String, !id.isEmpty { return id }
        if let id = userInfo["bookingId"] as? String, !id.isEmpty { return id }
        if let url = userInfo["url"] as? String,
           let parts = URLComponents(string: url),
           let id = parts.queryItems?.first(where: { $0.name == "job" })?.value, !id.isEmpty { return id }
        return nil
    }
}

struct Banner: Identifiable, Equatable {
    enum Kind { case success, problem }
    let id = UUID()
    let text: String
    let kind: Kind
}

enum AppTab: Hashable { case today, jobs, earnings, inbox, account }

/// One reason an Easer can give for declining an offer. The codes are the
/// website's (assembler/my-assignments.html decline sheet).
struct DeclineReason: Identifiable, Hashable {
    let code: String
    let label: String
    var id: String { code }
}

/// A job the Easer just completed, for the completion screen.
struct CompletedJob: Identifiable {
    let id: String
    let title: String
    let pay: String?
}

@MainActor
final class EaserStore: ObservableObject {
    /// The selected tab, so an inbox item can open the screen it is about.
    @Published var tab: AppTab = .today
    /// What the platform needs from the Easer (payout setup, a policy to acknowledge).
    @Published var requiredActions: [RequiredAction] = []
    /// Set when a job is completed; the completion screen shows it once.
    @Published var justCompleted: CompletedJob?
    /// Offers already seen, so only a new one is felt (nil until the first list).
    private var knownOfferIDs: Set<String>?

    static let declineReasons: [DeclineReason] = [
        DeclineReason(code: "scheduling_conflict", label: String(localized: "Scheduling conflict")),
        DeclineReason(code: "too_far", label: String(localized: "Too far from my location")),
        DeclineReason(code: "not_my_skill", label: String(localized: "Not in my service scope")),
        DeclineReason(code: "unavailable", label: String(localized: "Currently unavailable")),
        // Codes from EASER_DECLINE_REASONS (api/_source-of-truth.js). The size
        // report ("Bigger than the booking says") needs its photo form, which
        // is on the web Easer app only.
        DeclineReason(code: "pay_too_low", label: String(localized: "Pay is too low for this job")),
        DeclineReason(code: "needs_two_people", label: String(localized: "Needs two people")),
    ]
    /// Every step other than going online is done. Offline alone is not "setup":
    /// the server counts being offline as not ready, so isReady cannot decide this.
    var setupComplete: Bool? {
        guard let r = readiness else { return nil }
        if let done = r.requirementsReady { return done }
        return r.missingItems.allSatisfy { $0 == "Availability enabled" }
    }

    /// A step other than going online still blocks job offers.
    var needsSetup: Bool { jobsLocked || setupComplete == false }

    /// The server's remaining setup items, without going online.
    var setupItems: [String] { (readiness?.missingItems ?? []).filter { $0 != "Availability enabled" } }

    /// Counts closings of the in-app browser, so a screen that sent the Easer to
    /// Stripe can ask the server for the result the moment they come back.
    @Published var browserCloses = 0
    enum Phase { case launching, signedOut, signedIn }

    @Published var phase: Phase = .launching
    @Published var profile: EaserProfile?
    @Published var readiness: Readiness?
    @Published var jobs: [EaserJob] = []
    @Published var newOffersAllowed = true
    @Published var offersPausedCode: String?
    /// The server refuses the job list until the account is approved: a status, not an error.
    @Published var jobsLocked = false
    @Published var setup: SetupStatus?
    @Published var offersPausedReason: String?
    /// Set from the scene: the app refreshes on its own only while it is on screen.
    var appActive = true
    @Published var earnings: EarningsEnvelope?
    /// Strikes in the window and whether new jobs are paused (api/assembler/reliability.js).
    @Published var reliability: Reliability?
    @Published var notices: [EaserNotice] = []
    /// Where older inbox items start; nil when every item is loaded.
    @Published var noticesNextBefore: String?
    @Published var loadedOnce = false
    @Published var loadProblem: String?
    @Published var banner: Banner? {
        // A cancelled request has no message; it is never shown.
        didSet { if banner?.text.isEmpty == true { banner = nil } }
    }
    @Published var busyJobs: Set<String> = []
    @Published var availabilityBusy = false
    @Published var alertsAuthorized: Bool?
    /// True once iOS has told us the notification permission at least once.
    @Published var alertsChecked = false
    @Published var textAlerts: TextAlerts?
    @Published var reviews: [EaserReview] = []
    @Published var connect: ConnectStatus?
    @Published var payoutsProblem: String?
    @Published var instantQuote: InstantQuote?
    @Published var payoutPreference = ""
    /// Location on the way: the Easer's own choice and whether the server offers it.
    /// Nil until the server answers; nil or unavailable shows nothing.
    @Published var enRouteSharing: EnRouteSharingPreference?
    @Published var enRouteSharingBusy = false
    /// A Stop sharing the server has not confirmed: the job's row says so, with Stop sharing again.
    @Published private(set) var enRouteStopPending: String?

    let api = EaserAPI()
    private let location = OneTimeLocation()
    let enRoute = EnRouteSharer.shared
    private var registeredPushToken: String?
    init() {
        api.onSessionEnded = { [weak self] in
            Task { @MainActor in self?.endSession(message: String(localized: "Please sign in again.")) }
        }
    }

    // MARK: Session

    func start() async {
        guard api.session != nil else { phase = .signedOut; return }
        restoreSnapshot()
        phase = .signedIn
        await refresh()
        await refreshAlertStatus(registerIfAllowed: true)
    }

    func signIn(email: String, password: String) async throws {
        let cleanEmail = email.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanEmail.isEmpty, !password.isEmpty else {
            throw EaserError(message: String(localized: "Enter your email and password."), status: 0)
        }
        try await api.signIn(email: cleanEmail, password: password)
        let me: EaserProfile
        do {
            me = try await api.profile()
        } catch {
            api.signOut()
            throw error
        }
        guard me.role == "assembler" else {
            api.signOut()
            throw EaserError(message: String(localized: "This app is for AssembleAtEase Easers. To book a service, visit assembleatease.com."), status: 403)
        }
        profile = me
        phase = .signedIn
        await refresh()
        await refreshAlertStatus(registerIfAllowed: true)
    }

    func signOut() async {
        // While still signed in, so a share on the way ends on the server too.
        await enRoute.stopAndClear(.signedOut)
        await unregisterPush()
        endSession(message: nil)
    }

    private func endSession(message: String?) {
        cache?.clear()
        enRoute.end(.signedOut, tellServer: true)
        enRouteSharing = nil
        requiredActions = []
        textAlerts = nil
        tab = .today
        api.signOut()
        profile = nil
        readiness = nil
        jobs = []
        earnings = nil
        notices = []
        noticesNextBefore = nil
        loadedOnce = false
        loadProblem = nil
        registeredPushToken = nil
        phase = .signedOut
        if let message { banner = Banner(text: message, kind: .problem) }
    }

    // MARK: Loading

    /// Each part loads on its own: a slow earnings ledger never hides a job offer.
    private enum LoadedPart {
        case profile(Result<EaserProfile, Error>)
        case jobs(Result<AssignmentsEnvelope, Error>)
        case readiness(Result<ReadinessEnvelope, Error>)
        case earnings(Result<EarningsEnvelope, Error>)
        case notices(Result<NoticesEnvelope, Error>)
        case texts(Result<TextAlerts, Error>)
        case actions(Result<RequiredActionsEnvelope, Error>)
        case reliability(Result<Reliability, Error>)
        case enRouteSharing(Result<EnRouteSharingPreference, Error>)
    }

    private var cache: SnapshotCache? { api.session.map { SnapshotCache(userID: $0.userID) } }

    /// Reads one screen's data and keeps the raw answer for the next launch.
    private func fetch<T: Decodable>(_ path: String, keep key: String, as type: T.Type) async throws -> T {
        let data = try await api.getData(path)
        let value: T
        do {
            value = try JSONDecoder().decode(T.self, from: data)
        } catch {
            throw EaserError(message: String(localized: "This screen could not be loaded right now. Pull down to try again."), status: 0)
        }
        cache?.save(data, as: key)
        return value
    }

    private func fetchProfile() async throws -> EaserProfile {
        let data = try await api.profileData()
        let me = try EaserAPI.decodeProfile(data)
        cache?.save(data, as: "profile")
        return me
    }

    /// The app opens on the last answers it had, then the refresh replaces them.
    private func restoreSnapshot() {
        guard let cache else { return }
        let decoder = JSONDecoder()
        if let data = cache.load("profile"), let me = try? EaserAPI.decodeProfile(data) { profile = me }
        if let data = cache.load("jobs"), let value = try? decoder.decode(AssignmentsEnvelope.self, from: data) {
            apply(value)
            loadedOnce = true
        }
        if let data = cache.load("readiness"), let value = try? decoder.decode(ReadinessEnvelope.self, from: data) { readiness = value.readiness }
        if let data = cache.load("notices"), let value = try? decoder.decode(NoticesEnvelope.self, from: data) {
            notices = value.notifications
            noticesNextBefore = value.nextBefore
        }
        if let data = cache.load("earnings"), let value = try? decoder.decode(EarningsEnvelope.self, from: data) { earnings = value }
        if let data = cache.load("texts"), let value = try? decoder.decode(TextAlerts.self, from: data) { textAlerts = value }
        if let data = cache.load("actions"), let value = try? decoder.decode(RequiredActionsEnvelope.self, from: data) { requiredActions = value.actions }
    }

    /// Each part is shown the moment it arrives: a slow earnings ledger never
    /// holds back a job offer, and the first screen paints as fast as its jobs.
    func refresh() async {
        guard api.session != nil else { return }
        await withTaskGroup(of: LoadedPart.self) { group in
            group.addTask {
                let result = await self.capture { try await self.fetch("/api/booking/my-assignments", keep: "jobs", as: AssignmentsEnvelope.self) }
                return .jobs(result)
            }
            group.addTask {
                let result = await self.capture { try await self.fetchProfile() }
                return .profile(result)
            }
            group.addTask {
                let result = await self.capture { try await self.fetch("/api/assembler/readiness", keep: "readiness", as: ReadinessEnvelope.self) }
                return .readiness(result)
            }
            group.addTask {
                let result = await self.capture { try await self.fetch("/api/assembler/notifications", keep: "notices", as: NoticesEnvelope.self) }
                return .notices(result)
            }
            group.addTask {
                let result = await self.capture { try await self.fetch("/api/assembler/earnings", keep: "earnings", as: EarningsEnvelope.self) }
                return .earnings(result)
            }
            group.addTask {
                let result = await self.capture { try await self.fetch("/api/assembler/sms-preference", keep: "texts", as: TextAlerts.self) }
                return .texts(result)
            }
            group.addTask {
                let result = await self.capture { try await self.fetch("/api/assembler/required-actions", keep: "actions", as: RequiredActionsEnvelope.self) }
                return .actions(result)
            }
            group.addTask {
                let result = await self.capture { try await self.fetch("/api/assembler/reliability", keep: "reliability", as: Reliability.self) }
                return .reliability(result)
            }
            group.addTask {
                // Never kept for the next launch: the server's answer decides each time.
                let result = await self.capture { try await self.api.get("/api/assembler/en-route-sharing?client=ios", as: EnRouteSharingPreference.self) }
                return .enRouteSharing(result)
            }
            for await part in group {
                switch part {
                case .jobs(let result):
                    switch result {
                    case .success(let value):
                        apply(value)
                        enRoute.reconcile(with: value.bookings)
                        loadProblem = nil
                        jobsLocked = false
                    case .failure(let error):
                        if (error as? EaserError)?.status == 403 {
                            jobsLocked = true
                            jobs = []
                            loadProblem = nil
                        } else if (error as? EaserError)?.isCancelled != true {
                            loadProblem = error.localizedDescription
                        }
                    }
                    loadedOnce = true
                case .profile(let result):
                    if case .success(let value) = result { profile = value }
                case .readiness(let result):
                    if case .success(let value) = result { readiness = value.readiness }
                case .notices(let result):
                    if case .success(let value) = result {
                        notices = value.notifications
                        noticesNextBefore = value.nextBefore
                    }
                case .earnings(let result):
                    if case .success(let value) = result { earnings = value }
                case .texts(let result):
                    if case .success(let value) = result { textAlerts = value }
                case .actions(let result):
                    if case .success(let value) = result { requiredActions = value.actions }
                case .reliability(let result):
                    if case .success(let value) = result { reliability = value }
                case .enRouteSharing(let result):
                    // A failed read keeps the last answer, so a running share keeps its Stop button.
                    if case .success(let value) = result {
                        enRouteSharing = value
                        settleStopPending(value)
                    }
                }
            }
        }
        loadedOnce = true
        // Setup steps are only asked for while something is unfinished; an approved
        // Easer never calls the onboarding endpoint.
        if needsSetup {
            setup = try? await api.get("/api/assembler/verification-link", as: SetupStatus.self)
        } else {
            setup = nil
        }
        // Retried here because on relaunch the token can arrive before the profile.
        await pushTokenChanged(PushRelay.shared.fcmToken)
    }

    private func apply(_ value: AssignmentsEnvelope) {
        // A new offer arriving while the app is open is felt, like a ride offer.
        let offerIDs = Set(value.bookings.filter { $0.needsAcceptance }.map(\.id))
        if let known = knownOfferIDs, !offerIDs.subtracting(known).isEmpty, appActive {
            UINotificationFeedbackGenerator().notificationOccurred(.success)
        }
        knownOfferIDs = offerIDs
        jobs = value.bookings
        newOffersAllowed = value.newOffersAllowed
        offersPausedCode = value.pausedCode
        offersPausedReason = value.pausedReason
    }

    /// Required actions that are not already a setup step on Today: job texts are
    /// a readiness step, so they show there once, not twice.
    var openRequiredActions: [RequiredAction] {
        requiredActions.filter { $0.rule != "sms_consent_missing" }
    }

    /// "I understand" on a policy notice. The server records it; nothing changes on hope.
    func acknowledge(_ action: RequiredAction) async {
        do {
            _ = try await api.call("POST", "/api/assembler/acknowledge-announcement", body: ["key": action.key])
            banner = Banner(text: String(localized: "Saved."), kind: .success)
            await refresh()
        } catch {
            banner = Banner(text: error.localizedDescription, kind: .problem)
        }
    }

    /// The light, frequent reload: jobs only. Offers expire, so the open app keeps current.
    func refreshJobs() async {
        guard api.session != nil, phase == .signedIn else { return }
        if let value = try? await fetch("/api/booking/my-assignments", keep: "jobs", as: AssignmentsEnvelope.self) {
            apply(value)
            enRoute.reconcile(with: value.bookings)
            loadProblem = nil
        }
    }

    func earning(for job: EaserJob) -> Earning? {
        earnings?.earnings.first { $0.bookingID == job.id }
    }

    /// Before completion: the server's estimate. After: the recorded earning, never a guess.
    func payText(for job: EaserJob) -> String {
        guard job.isFinished else { return job.payText }
        if let earned = earning(for: job) { return Format.money(cents: earned.amountCents) }
        guard earnings != nil else { return "\u{2014}" }
        return ["cancelled", "declined", "refunded"].contains(job.status) ? String(localized: "No payout") : String(localized: "Processing")
    }

    private func capture<T>(_ work: @escaping () async throws -> T) async -> Result<T, Error> {
        do { return .success(try await work()) } catch { return .failure(error) }
    }

    func job(_ id: String) -> EaserJob? { jobs.first { $0.id == id } }

    var offers: [EaserJob] { jobs.filter { $0.needsAcceptance }.sorted { $0.startSortKey < $1.startSortKey } }
    var activeJob: EaserJob? { jobs.first { $0.isActive } }
    var upcoming: [EaserJob] {
        jobs.filter { !$0.needsAcceptance && !$0.isActive && !$0.isFinished }.sorted { $0.startSortKey < $1.startSortKey }
    }
    var past: [EaserJob] { jobs.filter { $0.isFinished } }
    var unreadCount: Int { notices.filter { !$0.read }.count }

    // MARK: Job actions (each waits for the server; nothing changes on hope)

    func accept(_ job: EaserJob) async {
        var body: [String: Any] = ["bookingId": job.id]
        if let token = job.acceptToken { body["token"] = token }
        await perform(job, success: String(localized: "Job accepted. It is in your schedule.")) {
            _ = try await self.api.call("POST", "/api/booking/accept-dispatch", body: body)
        }
    }

    func decline(_ job: EaserJob, reason: String?) async {
        var body: [String: Any] = ["bookingId": job.id, "reason": reason ?? NSNull()]
        if let token = job.offerToken { body["token"] = token }
        await perform(job, success: String(localized: "Offer declined.")) {
            _ = try await self.api.call("POST", "/api/booking/decline-dispatch", body: body)
        }
    }

    /// On the way. With location sharing chosen, the background session is made
    /// here, at the tap, while the app is on screen; the share opens only once the
    /// server has saved the stage. True when the Easer has not chosen yet, so the
    /// job screen asks once.
    @discardableResult
    func startTravel(_ job: EaserJob) async -> Bool {
        let choice = enRouteChoice(for: job)
        if choice == .on { enRoute.arm(for: job) }
        let moved = await perform(job, success: String(localized: "The customer has been told you are on the way.")) {
            _ = try await self.api.call("POST", "/api/booking/easer-status", body: ["bookingId": job.id, "stage": "en_route"])
        }
        guard moved else {
            enRoute.disarm(job.id)
            return false
        }
        if choice == .on { await startEnRouteShare(job) }
        return choice == .undecided
    }

    /// Location for the check-in itself is asked for here, once. A share on the
    /// way ends on this phone once the server has the arrival; the server ends its
    /// side with the same request.
    func arrived(_ job: EaserJob) async {
        busyJobs.insert(job.id)
        var body: [String: Any] = ["bookingId": job.id, "stage": "arrived"]
        if let here = await location.current() {
            body["lat"] = here.coordinate.latitude
            body["lng"] = here.coordinate.longitude
            body["accuracy"] = here.horizontalAccuracy
        }
        let moved = await perform(job, success: String(localized: "Checked in.")) {
            _ = try await self.api.call("POST", "/api/booking/easer-status", body: body)
        }
        if moved { enRoute.end(.arrived) }
    }

    func startJob(_ job: EaserJob) async {
        await perform(job, success: String(localized: "Job started.")) {
            _ = try await self.api.call("POST", "/api/booking/easer-status", body: ["bookingId": job.id, "stage": "in_progress"])
        }
    }

    /// Photos first, one per booked unit still missing, then completion.
    /// Returns true only when the server confirms completion.
    func complete(_ job: EaserJob, photos: [UIImage]) async -> Bool {
        busyJobs.insert(job.id)
        defer { busyJobs.remove(job.id) }
        do {
            let currentJob = jobs.first(where: { $0.id == job.id }) ?? job
            guard currentJob.completionPhotoCountKnown,
                  let remaining = currentJob.remainingCompletionPhotoCount,
                  remaining >= 0 else {
                banner = Banner(text: String(localized: "The required photo count could not be loaded. Refresh the job and try again."), kind: .problem)
                await refreshJobs()
                return false
            }
            guard photos.count >= remaining else {
                banner = Banner(text: String(localized: "Add \(remaining) clear completion photo\(remaining == 1 ? "" : "s"), one for each booked item still missing."), kind: .problem)
                return false
            }
            for (index, photo) in photos.prefix(remaining).enumerated() {
                guard let jpeg = PhotoPrep.jpeg(from: photo) else {
                    banner = Banner(text: String(localized: "Photo \(index + 1) could not be prepared. Take a new one and try again."), kind: .problem)
                    await refreshJobs()
                    return false
                }
                try await api.call("POST", "/api/booking/upload-evidence", body: [
                    "bookingId": job.id,
                    "fileBase64": jpeg.base64EncodedString(),
                    "mimeType": "image/jpeg",
                    "evidenceType": "completion_photo",
                ])
            }
            try await api.call("POST", "/api/booking/assembler-complete", body: ["bookingId": job.id])
            UINotificationFeedbackGenerator().notificationOccurred(.success)
            justCompleted = CompletedJob(id: job.id, title: job.title, pay: job.payEstimateCents.map { Format.money(cents: $0) })
            await refresh()
            return true
        } catch {
            banner = Banner(text: error.localizedDescription, kind: .problem)
            await refresh()
            return false
        }
    }

    /// Uploads all remaining photos requested for a completed job.
    func sendRequestedPhotos(_ photos: [UIImage], for job: EaserJob) async -> Bool {
        let currentJob = jobs.first(where: { $0.id == job.id }) ?? job
        guard currentJob.completionPhotoCountKnown,
              let remaining = currentJob.remainingCompletionPhotoCount,
              remaining >= 0 else {
            banner = Banner(text: String(localized: "The required photo count could not be loaded. Refresh the job and try again."), kind: .problem)
            await refreshJobs()
            return false
        }
        guard photos.count >= remaining else {
            banner = Banner(text: String(localized: "Add \(remaining) clear completion photo\(remaining == 1 ? "" : "s") to continue."), kind: .problem)
            return false
        }
        do {
            for (index, image) in photos.prefix(remaining).enumerated() {
                guard let jpeg = PhotoPrep.jpeg(from: image) else {
                    throw AppError(message: String(localized: "Photo \(index + 1) could not be prepared. Take a new one and try again."), status: 0)
                }
                try await api.call("POST", "/api/booking/upload-evidence", body: [
                    "bookingId": job.id,
                    "fileBase64": jpeg.base64EncodedString(),
                    "mimeType": "image/jpeg",
                    "evidenceType": "completion_photo",
                ])
            }
            banner = Banner(text: String(localized: "Photos sent to AssembleAtEase."), kind: .success)
            await refresh()
            return true
        } catch {
            banner = Banner(text: error.localizedDescription, kind: .problem)
            await refresh()
            return false
        }
    }

    /// True only when the server accepted the change.
    @discardableResult
    private func perform(_ job: EaserJob, success: String, _ work: @escaping () async throws -> Void) async -> Bool {
        busyJobs.insert(job.id)
        defer { busyJobs.remove(job.id) }
        var accepted = false
        do {
            try await work()
            banner = Banner(text: success, kind: .success)
            accepted = true
        } catch {
            banner = Banner(text: error.localizedDescription, kind: .problem)
        }
        await refresh()
        return accepted
    }

    // MARK: Location on the way (owner, 2026-12-22)

    /// What the job screen shows about sharing for one job, or nothing.
    enum EnRouteRow: Equatable {
        case sharing, starting, startedNoPoint, stopFailed, locationOff, preciseOff, timeLimit(Int), canShare
    }

    /// The Easer's choice, for a job this Easer leads, while the server offers sharing.
    private func enRouteChoice(for job: EaserJob) -> EnRouteSharingPreference.Choice? {
        guard !job.isHelper, let preference = enRouteSharing, preference.available else { return nil }
        return preference.choice
    }

    /// How long a share lasts, in whole hours, from the server.
    var enRouteHours: Int { max(1, (enRouteSharing?.maxMinutes ?? 0) / 60) }

    /// A running share always shows, with its Stop button, even when the setting
    /// could not be read. Anything else shows only while the job is on the way.
    func enRouteRow(for job: EaserJob) -> EnRouteRow? {
        switch enRoute.state {
        case .sharing(let id) where id == job.id: return .sharing
        // Open on the server, no point stored yet: Stop sharing is offered already.
        case .starting(let id) where id == job.id: return enRoute.isSharing(job.id) ? .startedNoPoint : .starting
        default: break
        }
        if enRouteStopPending == job.id { return .stopFailed }
        guard job.status == "en_route", let choice = enRouteChoice(for: job) else { return nil }
        switch enRoute.state {
        case .blocked(let id, let why) where id == job.id: return why == .preciseOff ? .preciseOff : .locationOff
        case .timeLimit(let id) where id == job.id: return .timeLimit(enRouteHours)
        default: break
        }
        if enRoute.isSharing(job.id) { return .startedNoPoint }
        return choice == .off ? nil : .canShare
    }

    /// Opens the share for a job already on the way. Quiet when it works; one
    /// dropped request is retried before anything is shown.
    @discardableResult
    func startEnRouteShare(_ job: EaserJob) async -> Bool {
        guard enRouteChoice(for: job) != nil else {
            enRoute.disarm(job.id)
            return false
        }
        guard await enRoute.prepare(job.id) else { return false }
        let body: [String: Any] = ["action": "start", "bookingId": job.id, "client": "ios"]
        var failure: AppError?
        for attempt in 0..<2 {
            do {
                let data = try await api.call("POST", "/api/booking/en-route-location", body: body)
                guard let reply = try? JSONDecoder().decode(EnRouteStartReply.self, from: data) else {
                    failure = AppError(message: String(localized: "Location sharing did not start. Try again."), status: 0)
                    break
                }
                if enRoute.begin(jobID: job.id, reply: reply, address: job.address) { return true }
                // Off, not offered or no longer chosen: the setting is read again and the row follows it.
                if ["off", "unavailable", "not_consented"].contains(reply.reason ?? "") {
                    if let value = try? await api.get("/api/assembler/en-route-sharing?client=ios", as: EnRouteSharingPreference.self) {
                        enRouteSharing = value
                    }
                }
                return false
            } catch let error as AppError {
                failure = error
                guard attempt == 0, error.status == 0 || error.status >= 500 else { break }
                try? await Task.sleep(nanoseconds: 1_500_000_000)
            } catch {
                failure = AppError(message: error.localizedDescription, status: 0)
                break
            }
        }
        enRoute.disarm(job.id)
        if let failure, !failure.isCancelled {
            let text = failure.status == 0 ? String(localized: "Location sharing did not start. Try again.") : failure.message
            banner = Banner(text: text, kind: .problem)
        }
        return false
    }

    /// The Easer's own choice, recorded by the server. Off ends any share on this
    /// phone first, whatever the server answers. On, with a job on the way, opens
    /// that job's share. Nil when saved; otherwise the server's reason.
    @discardableResult
    func setEnRouteSharing(_ on: Bool, for job: EaserJob? = nil, announce: Bool = true) async -> String? {
        let named = job.map { picked in jobs.first { $0.id == picked.id } ?? picked }
        let target = on ? (named ?? jobs.first { $0.status == "en_route" && !$0.isHelper }) : nil
        // At the tap, while the app is on screen.
        if let target { enRoute.arm(for: target) }
        if !on { await enRoute.stopAndClear(.turnedOff) }
        enRouteSharingBusy = true
        defer { enRouteSharingBusy = false }
        do {
            let data = try await api.call("POST", "/api/assembler/en-route-sharing", body: ["enabled": on, "client": "ios"])
            if let value = try? JSONDecoder().decode(EnRouteSharingPreference.self, from: data) { enRouteSharing = value }
        } catch {
            if let target { enRoute.disarm(target.id) }
            if (error as? AppError)?.isCancelled == true { return "" }
            if announce { banner = Banner(text: error.localizedDescription, kind: .problem) }
            return error.localizedDescription
        }
        if announce {
            banner = Banner(text: on ? String(localized: "Location sharing is on.") : String(localized: "Location sharing is off."), kind: .success)
        }
        if let target {
            if (jobs.first { $0.id == target.id } ?? target).status == "en_route" {
                await startEnRouteShare(target)
            } else {
                enRoute.disarm(target.id)
            }
        }
        return nil
    }

    /// Stop sharing on the job screen: this phone stops at once, then the server,
    /// with the share's token and then the sign-in. "Stopped" only once the
    /// server confirms (Article 16).
    func stopEnRouteSharing() async {
        let id = enRoute.bookingID ?? enRouteStopPending
        var stopped = await enRoute.stopAndClear(.stoppedByEaser)
        if !stopped, let id { stopped = await stopShareSignedIn(id) }
        if stopped {
            enRouteStopPending = nil
            banner = Banner(text: String(localized: "Location sharing stopped."), kind: .success)
        } else {
            enRouteStopPending = id
            banner = Banner(text: String(localized: "Location sharing did not stop. Try again."), kind: .problem)
        }
    }

    /// The share ended with the sign-in, when its token could not end it. A job no
    /// longer this Easer's has nothing left to stop.
    private func stopShareSignedIn(_ id: String) async -> Bool {
        do {
            _ = try await api.call("POST", "/api/booking/en-route-location", body: ["action": "stop", "bookingId": id])
            return true
        } catch let error as AppError {
            return error.status == 403 || error.status == 404
        } catch {
            return false
        }
    }

    /// A stop that did not confirm is settled by the server's own answer: no
    /// share counted for that job any more.
    private func settleStopPending(_ value: EnRouteSharingPreference) {
        guard let pending = enRouteStopPending, value.activeShareBookingID != pending else { return }
        enRouteStopPending = nil
        banner = Banner(text: String(localized: "Location sharing stopped."), kind: .success)
    }

    // MARK: Help and the rest of the job (owner audit, 2026-10-12)

    /// The kinds of help an Easer asks for from a job (api/booking/_easer-support.js).
    static let helpTopics: [(type: String, title: String)] = [
        ("job_issue", "Problem with the job"),
        ("cannot_make", "I can't make this job"),
        ("customer_unavailable", "Customer isn't here"),
        ("safety_concern", "Safety concern"),
        ("other", "Something else"),
    ]

    /// Sends a help request to AssembleAtEase about this job. Returns the problem to show, or nil once sent.
    func requestHelp(_ job: EaserJob, type: String, note: String) async -> String? {
        let title = Self.helpTopics.first(where: { $0.type == type })?.title ?? "Help request"
        let body = note.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "[\(title)]" : "[\(title)]\n\(note)"
        do {
            _ = try await api.call("POST", "/api/booking/message", body: ["bookingId": job.id, "body": body, "sender": "assembler", "supportType": type])
            banner = Banner(text: type == "safety_concern" ? String(localized: "Urgent report sent.") : String(localized: "Sent to AssembleAtEase."), kind: .success)
            return nil
        } catch {
            return error.localizedDescription.isEmpty ? String(localized: "That did not go through. Try again.") : error.localizedDescription
        }
    }

    /// Customer isn't here: tells the customer and starts the wait, or after the
    /// wait reports a no-show (api/booking/customer-unavailable.js).
    func customerUnavailable(_ job: EaserJob, action: String, note: String = "") async -> String? {
        busyJobs.insert(job.id)
        defer { busyJobs.remove(job.id) }
        do {
            _ = try await api.call("POST", "/api/booking/customer-unavailable", body: ["bookingId": job.id, "action": action, "note": note])
            banner = Banner(text: action == "start" ? String(localized: "The customer was told you're here.") : String(localized: "No-show reported. You can leave."), kind: .success)
            await refreshJobs()
            return nil
        } catch {
            return error.localizedDescription.isEmpty ? String(localized: "That did not go through. Try again.") : error.localizedDescription
        }
    }

    /// Running late: one message to the customer through the platform.
    func runningLate(_ job: EaserJob, minutes: Int) async {
        await perform(job, success: String(localized: "The customer was told.")) {
            _ = try await self.api.call("POST", "/api/booking/message", body: [
                "bookingId": job.id,
                "body": "Running about \(minutes) minutes late. I'm on my way.",
                "sender": "assembler",
                "target": "customer",
            ])
        }
    }

    func extraWorkOptions(_ job: EaserJob) async -> ExtraWorkOptions? {
        try? await api.get("/api/booking/extra-work?bookingId=" + EaserAPI.query(job.id), as: ExtraWorkOptions.self)
    }

    /// Sends catalog items to the customer to approve. Returns the problem to show, or nil once sent.
    func requestExtraWork(_ job: EaserJob, items: [(service: String, name: String, qty: Int)], note: String) async -> String? {
        let payload: [[String: Any]] = items.map { ["service": $0.service, "name": $0.name, "qty": $0.qty] }
        do {
            let data = try await api.call("POST", "/api/booking/extra-work", body: ["bookingId": job.id, "items": payload, "note": note])
            let message = (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["message"] as? String
            banner = Banner(text: message ?? String(localized: "Sent to the customer to approve."), kind: .success)
            await refreshJobs()
            return nil
        } catch {
            return error.localizedDescription.isEmpty ? String(localized: "That did not go through. Try again.") : error.localizedDescription
        }
    }

    func timeProposalOptions(_ job: EaserJob) async -> TimeProposalOptions? {
        try? await api.get("/api/booking/time-proposal?bookingId=" + EaserAPI.query(job.id), as: TimeProposalOptions.self)
    }

    /// Proposes a new time to the customer. Returns the problem to show, or nil once sent.
    func proposeTime(_ job: EaserJob, date: String, time: String, note: String) async -> String? {
        do {
            _ = try await api.call("POST", "/api/booking/time-proposal", body: ["bookingId": job.id, "action": "propose", "date": date, "time": time, "note": note])
            banner = Banner(text: String(localized: "Sent to the customer."), kind: .success)
            await refreshJobs()
            return nil
        } catch {
            return error.localizedDescription.isEmpty ? String(localized: "That did not go through. Try again.") : error.localizedDescription
        }
    }

    func withdrawTimeProposal(_ job: EaserJob) async {
        await perform(job, success: String(localized: "Proposed time withdrawn.")) {
            _ = try await self.api.call("POST", "/api/booking/time-proposal", body: ["bookingId": job.id, "action": "withdraw"])
        }
    }

    /// Reasons an Easer can flag a customer (api/booking/customer-feedback.js).
    static let customerFlagReasons: [(code: String, label: String)] = [
        ("safety", "Safety concern"),
        ("conduct", String(localized: "Rude or abusive")),
        ("payment", String(localized: "Asked to pay outside the app")),
        ("access", String(localized: "Could not access the home")),
        ("other", String(localized: "Other")),
    ]

    /// Private rating of the customer after the job. Returns the problem to show, or nil once saved.
    func rateCustomer(_ job: EaserJob, rating: Int?, flagReason: String?, note: String) async -> String? {
        var body: [String: Any] = ["bookingId": job.id, "flagged": flagReason != nil, "note": note]
        if let rating { body["rating"] = rating }
        if let flagReason { body["flagReason"] = flagReason }
        do {
            _ = try await api.call("POST", "/api/booking/customer-feedback", body: body)
            banner = Banner(text: String(localized: "Thanks. Only AssembleAtEase sees this."), kind: .success)
            await refreshJobs()
            return nil
        } catch {
            return error.localizedDescription.isEmpty ? String(localized: "That did not go through. Try again.") : error.localizedDescription
        }
    }

    func workPreferences() async -> WorkPreferences? {
        try? await api.get("/api/assembler/work-preferences", as: WorkPreferences.self)
    }

    /// The Easer's referral link and progress (api/assembler/referral.js).
    func referralInfo() async -> ReferralInfo? {
        try? await api.get("/api/assembler/referral", as: ReferralInfo.self)
    }

    /// Saves services (nil = all), weekly hours (nil = any time) and, when given,
    /// the travel distance in miles. Returns the problem to show, or nil once saved.
    func saveWorkPreferences(services: [String]?, availability: [String: [WorkWindow]]?, travelRadiusMiles: Int? = nil) async -> String? {
        var body: [String: Any] = [:]
        if let travelRadiusMiles { body["travelRadiusMiles"] = travelRadiusMiles }
        body["services"] = services.map { $0 as Any } ?? NSNull()
        if let availability {
            var days: [String: Any] = [:]
            for (day, windows) in availability { days[day] = windows.map { ["start": $0.start, "end": $0.end] } }
            body["availability"] = days
        } else {
            body["availability"] = NSNull()
        }
        do {
            _ = try await api.call("POST", "/api/assembler/work-preferences", body: body)
            banner = Banner(text: String(localized: "Work preferences saved."), kind: .success)
            return nil
        } catch {
            return error.localizedDescription.isEmpty ? String(localized: "That did not go through. Try again.") : error.localizedDescription
        }
    }

    // MARK: Availability

    /// Same checks as the web dashboard before going online: closure, suspension, readiness.
    func setAvailable(_ on: Bool) async {
        guard let me = profile, me.isAvailable != on else { return }
        if on {
            if me.closureHeld {
                banner = Banner(text: String(localized: "Your account closure request is open."), kind: .problem)
                return
            }
            if let ready = readiness {
                if ready.suspended {
                    banner = Banner(text: String(localized: "Your account is paused. Contact \(Site.supportEmail) to reactivate it."), kind: .problem)
                    return
                }
                // Being offline is what this switch fixes, so only the other steps block it.
                if needsSetup {
                    let missing = setupItems.joined(separator: ", ")
                    banner = Banner(text: missing.isEmpty ? String(localized: "Finish your setup before going online.") : String(localized: "Still needed before going online: \(missing)"), kind: .problem)
                    return
                }
            }
        }
        availabilityBusy = true
        defer { availabilityBusy = false }
        do {
            try await api.setAvailable(on)
            profile = try await api.profile()
            if on { await requestAlertsIfNeeded() }
        } catch {
            banner = Banner(text: error.localizedDescription, kind: .problem)
        }
    }

    // MARK: Profile photo

    /// Customers see this photo on their booking, so it is saved only when the server confirms.
    func updateProfilePhoto(_ image: UIImage) async -> Bool {
        guard let dataURL = ProfilePhotoPrep.dataURL(from: image) else {
            banner = Banner(text: String(localized: "That photo could not be prepared. Try a different photo."), kind: .problem)
            return false
        }
        do {
            try await api.setProfilePhoto(dataURL)
            profile = try await api.profile()
            banner = Banner(text: String(localized: "Profile photo saved."), kind: .success)
            // A requested photo is a setup step; Today updates from the server.
            await refresh()
            return true
        } catch {
            banner = Banner(text: error.localizedDescription, kind: .problem)
            return false
        }
    }

    // MARK: Releasing a job, extra photos, damage

    /// The reliability cost of releasing, calculated by the server before anything changes.
    func releaseImpact(_ job: EaserJob) async throws -> ReleaseImpact? {
        let data = try await api.call("POST", "/api/booking/drop-job", body: ["bookingId": job.id, "preview": true])
        return try? JSONDecoder().decode(ReleasePreviewEnvelope.self, from: data).impact
    }

    static let releaseReasons = ["Emergency", "Vehicle issue", "Running too late", "Schedule conflict", "Other"]

    func release(_ job: EaserJob, reason: String, note: String) async -> Bool {
        busyJobs.insert(job.id)
        defer { busyJobs.remove(job.id) }
        do {
            let trimmed = note.trimmingCharacters(in: .whitespacesAndNewlines)
            var body: [String: Any] = ["bookingId": job.id, "reason": reason]
            body["note"] = trimmed.isEmpty ? NSNull() : String(trimmed.prefix(1200))
            _ = try await api.call("POST", "/api/booking/drop-job", body: body)
            banner = Banner(text: String(localized: "You're off this job."), kind: .success)
            await refresh()
            return true
        } catch {
            banner = Banner(text: error.localizedDescription, kind: .problem)
            return false
        }
    }

    func customerPhotos(for job: EaserJob) async -> [CustomerPhoto] {
        (try? await api.get("/api/booking/customer-photos?bookingId=" + EaserAPI.query(job.id), as: CustomerPhotosEnvelope.self).photos) ?? []
    }

    /// A photo AssembleAtEase asked for, or a damage report. Damage needs a description.
    func sendPhoto(_ image: UIImage, for job: EaserJob, damageNote: String?) async -> Bool {
        guard let jpeg = PhotoPrep.jpeg(from: image) else {
            banner = Banner(text: String(localized: "That photo could not be prepared. Take a new one and try again."), kind: .problem)
            return false
        }
        var body: [String: Any] = [
            "bookingId": job.id,
            "fileBase64": jpeg.base64EncodedString(),
            "mimeType": "image/jpeg",
            "evidenceType": damageNote == nil ? "completion_photo" : "damage_claim",
        ]
        if let damageNote { body["notes"] = damageNote }
        do {
            _ = try await api.call("POST", "/api/booking/upload-evidence", body: body)
            banner = Banner(text: damageNote == nil ? String(localized: "Photo sent to AssembleAtEase.") : String(localized: "Damage report sent. AssembleAtEase will follow up."), kind: .success)
            await refresh()
            return true
        } catch {
            banner = Banner(text: error.localizedDescription, kind: .problem)
            return false
        }
    }

    // MARK: Profile and account

    var email: String? { api.session?.email }

    /// Text alerts and reviews, loaded when the Easer opens their profile.
    func loadProfileExtras() async {
        async let texts = capture { try await self.api.get("/api/assembler/sms-preference", as: TextAlerts.self) }
        async let mine = capture { try await self.api.get("/api/assembler/reviews", as: ReviewsEnvelope.self) }
        let (t, r) = await (texts, mine)
        if case .success(let value) = t { textAlerts = value }
        if case .success(let value) = r { reviews = value.reviews }
    }

    /// Text consent is recorded by the server when the Easer asks for it (TCPA).
    func setTextAlerts(_ on: Bool) async {
        do {
            let data = try await api.call("POST", "/api/assembler/sms-preference", body: ["enabled": on])
            textAlerts = try? JSONDecoder().decode(TextAlerts.self, from: data)
            banner = Banner(text: on ? String(localized: "Job texts are on.") : String(localized: "Job texts are off."), kind: .success)
            // Job texts are a setup step; the setup card updates from the server.
            await refresh()
        } catch {
            banner = Banner(text: error.localizedDescription, kind: .problem)
        }
    }

    /// Saves only what changed. The server decides which fields may change.
    /// The phone number changes only through a texted code (sendPhoneCode /
    /// confirmPhoneCode); the database refuses it here (migration 109).
    func saveDetails(fullName: String, city: String, state: String, zip: String) async -> Bool {
        guard let me = profile else { return false }
        var updates: [String: Any] = [:]
        func clean(_ value: String) -> String { value.trimmingCharacters(in: .whitespacesAndNewlines) }
        if !me.identityVerified {
            if clean(fullName) != (me.fullName ?? "") { updates["full_name"] = clean(fullName) }
            if clean(city) != (me.city ?? "") { updates["city"] = clean(city) }
            if clean(state) != (me.state ?? "") { updates["state"] = clean(state) }
            if clean(zip) != (me.zip ?? "") { updates["zip"] = clean(zip) }
        }
        guard !updates.isEmpty else { return true }
        do {
            try await api.updateDetails(updates)
            profile = try await api.profile()
            banner = Banner(text: String(localized: "Profile saved."), kind: .success)
            return true
        } catch {
            banner = Banner(text: error.localizedDescription, kind: .problem)
            return false
        }
    }

    // MARK: Phone number

    /// Texts a 6-digit code to a new number. The number on file keeps getting
    /// texts until the code is entered. Returns the problem to show, or nil once sent.
    func sendPhoneCode(to phone: String) async -> String? {
        do {
            _ = try await api.call("POST", "/api/assembler/phone-verification", body: ["action": "send", "phone": phone])
            return nil
        } catch {
            let message = error.localizedDescription
            return message.isEmpty ? String(localized: "The code could not be sent. Try again.") : message
        }
    }

    /// Saves the new number once the texted code matches. Returns the problem to show, or nil once saved.
    func confirmPhoneCode(_ code: String) async -> String? {
        do {
            _ = try await api.call("POST", "/api/assembler/phone-verification", body: ["action": "verify", "code": code])
        } catch {
            let message = error.localizedDescription
            return message.isEmpty ? String(localized: "The code could not be checked. Try again.") : message
        }
        banner = Banner(text: String(localized: "Phone number updated."), kind: .success)
        await refresh()
        return nil
    }

    func sendPasswordReset() async {
        guard let email else {
            banner = Banner(text: String(localized: "Use Forgot password on the sign-in screen."), kind: .problem)
            return
        }
        do {
            try await api.sendPasswordReset(to: email)
            banner = Banner(text: String(localized: "Check \(email) for a link to set a new password."), kind: .success)
        } catch {
            banner = Banner(text: error.localizedDescription, kind: .problem)
        }
    }

    // MARK: Onboarding: agreement, identity, approval

    /// Records the signed agreement and Code of Conduct exactly as the website does
    /// (verification-link POST with the Easer's own session). Returns Stripe's
    /// identity page when verification is still needed.
    func signAgreement(fullName: String) async -> URL? {
        do {
            let data = try await api.call("POST", "/api/assembler/verification-link", body: [
                "fullName": fullName.trimmingCharacters(in: .whitespacesAndNewlines),
                "contractorAgreementSigned": true,
                "codeOfConductAccepted": true,
            ])
            let start = try? JSONDecoder().decode(VerificationStart.self, from: data)
            banner = Banner(text: start?.verificationURL != nil
                            ? String(localized: "Agreement signed. Next, verify your ID.")
                            : String(localized: "Agreement signed."), kind: .success)
            await refresh()
            return start?.verificationURL
        } catch {
            banner = identityStartBanner(error)
            // The agreement is saved before the check is asked to start.
            if ["IDENTITY_IN_REVIEW", "IDENTITY_NOT_ELIGIBLE"].contains((error as? AppError)?.code ?? "") { await refresh() }
            return nil
        }
    }

    /// A refusal to start the ID check, in the app's language when the server
    /// named it (api/assembler/verification-link.js): the check is being
    /// reviewed (IDENTITY_IN_REVIEW) or a new one cannot pass (IDENTITY_NOT_ELIGIBLE).
    /// Anything else is the server's sentence as written.
    private func identityStartBanner(_ error: Error) -> Banner {
        switch (error as? AppError)?.code ?? "" {
        case "IDENTITY_IN_REVIEW":
            return Banner(text: String(localized: "We're checking your ID. We'll email you when it's done."), kind: .success)
        case "IDENTITY_NOT_ELIGIBLE":
            return Banner(text: String(localized: "Your ID check did not go through. Easers must be 18 or older."), kind: .problem)
        default:
            return Banner(text: error.localizedDescription, kind: .problem)
        }
    }

    /// Starts Stripe identity verification once the agreement is on file.
    func identityVerificationLink() async -> URL? {
        do {
            let data = try await api.call("POST", "/api/assembler/verification-link", body: [:])
            let start = try? JSONDecoder().decode(VerificationStart.self, from: data)
            if start?.alreadyVerified == true {
                banner = Banner(text: String(localized: "Your identity is already verified."), kind: .success)
                await refresh()
                return nil
            }
            if let url = start?.verificationURL { return url }
            banner = Banner(text: String(localized: "Identity verification could not be started. Try again."), kind: .problem)
        } catch {
            banner = identityStartBanner(error)
        }
        return nil
    }

    // MARK: Payouts

    /// Bank payout setup, instant payout and the manual payout preference.
    func loadPayouts(afterStripe: Bool = false) async {
        do {
            let status = try await api.get("/api/assembler/connect-status" + (afterStripe ? "?refresh=true" : ""), as: ConnectStatus.self)
            connect = status
            payoutsProblem = nil
            if status.enabled {
                // This build shows a zero fee as no fee line, so a fee-free offer may be sent.
                let data = try? await api.call("POST", "/api/assembler/instant-payout", body: ["action": "quote", "rendersZeroFee": true])
                instantQuote = data.flatMap { try? JSONDecoder().decode(InstantQuote.self, from: $0) }
            } else {
                instantQuote = nil
                if let saved = try? await api.get("/api/assembler/payout-preference", as: PayoutPreference.self) {
                    payoutPreference = saved.preference
                }
            }
        } catch {
            connect = nil
            payoutsProblem = String(localized: "Payout setup could not be loaded. Pull down to try again.")
        }
    }

    struct PayoutMethod: Hashable { let value: String; let label: String }

    /// The website's list (assembler/payouts.html).
    static let payoutMethods: [PayoutMethod] = [
        PayoutMethod(value: "ach", label: String(localized: "ACH bank transfer")),
        PayoutMethod(value: "zelle", label: "Zelle"),
        PayoutMethod(value: "paypal", label: "PayPal"),
        PayoutMethod(value: "check", label: String(localized: "Check")),
    ]

    func savePayoutPreference(_ value: String) async {
        do {
            _ = try await api.call("POST", "/api/assembler/payout-preference", body: ["preference": value])
            payoutPreference = value
            banner = Banner(text: String(localized: "Payout method saved."), kind: .success)
        } catch {
            banner = Banner(text: error.localizedDescription, kind: .problem)
        }
    }

    /// Stripe's own pages for bank details. Returns the link to open, or nil after showing why not.
    func payoutSetupLink(manage: Bool) async -> URL? {
        do {
            let data = try await api.call("POST", manage ? "/api/assembler/connect-login" : "/api/assembler/connect-link")
            if let url = try JSONDecoder().decode(LinkEnvelope.self, from: data).url { return url }
            banner = Banner(text: String(localized: "Payout setup could not be opened. Try again."), kind: .problem)
        } catch {
            banner = Banner(text: error.localizedDescription, kind: .problem)
        }
        return nil
    }

    /// Sends the instant payout at the fee and amount the Easer was shown; the server refuses either if it changed.
    func sendInstantPayout(_ quote: InstantQuote) async {
        var refusal: String?
        do {
            let data = try await api.call("POST", "/api/assembler/instant-payout", body: ["action": "payout", "acknowledgedFeeCents": Int(quote.feeCents.rounded()), "acknowledgedNetCents": Int(quote.netCents.rounded())])
            let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
            banner = Banner(text: (json?["message"] as? String) ?? String(localized: "Your payout is on its way."), kind: .success)
        } catch {
            refusal = error.localizedDescription
        }
        await loadPayouts()
        // Said once: when the Payouts screen now shows the same reason, no banner repeats it.
        if let refusal, instantQuote?.reason != refusal {
            banner = Banner(text: refusal, kind: .problem)
        }
        await refresh()
    }

    // MARK: Inbox and messages

    func markRead(_ ids: [String]) async {
        guard !ids.isEmpty else { return }
        do {
            // Shown as read only after the server saved it.
            try await api.call("POST", "/api/assembler/notifications", body: ["ids": ids])
            let saved = Set(ids)
            for index in notices.indices where saved.contains(notices[index].id) { notices[index].read = true }
        } catch {
            banner = Banner(text: error.localizedDescription, kind: .problem)
        }
    }

    /// The next older page of the inbox.
    func loadOlderNotices() async {
        guard let before = noticesNextBefore else { return }
        do {
            let page = try await api.get("/api/assembler/notifications?before=" + EaserAPI.query(before), as: NoticesEnvelope.self)
            let known = Set(notices.map(\.id))
            notices += page.notifications.filter { !known.contains($0.id) }
            noticesNextBefore = page.nextBefore
        } catch {
            banner = Banner(text: error.localizedDescription, kind: .problem)
        }
    }

    func messages(for job: EaserJob) async throws -> [JobMessage] {
        try await api.get("/api/booking/message?bookingId=" + EaserAPI.query(job.id), as: MessagesEnvelope.self).messages
    }

    func send(_ text: String, about job: EaserJob, toCustomer: Bool) async throws {
        var body: [String: Any] = ["bookingId": job.id, "body": text, "sender": "assembler"]
        if toCustomer { body["target"] = "customer" }
        try await api.call("POST", "/api/booking/message", body: body)
    }

    // MARK: Account

    func requestClosure(reason: String) async -> Bool {
        do {
            try await api.call("POST", "/api/assembler/request-account-closure", body: ["reason": reason])
            banner = Banner(text: String(localized: "Closure request received. You're offline."), kind: .success)
            await refresh()
            return true
        } catch {
            banner = Banner(text: error.localizedDescription, kind: .problem)
            return false
        }
    }

    // MARK: Job alerts

    func refreshAlertStatus(registerIfAllowed: Bool) async {
        let settings = await UNUserNotificationCenter.current().notificationSettings()
        let allowed = settings.authorizationStatus == .authorized || settings.authorizationStatus == .provisional
        alertsAuthorized = settings.authorizationStatus == .notDetermined ? nil : allowed
        alertsChecked = true
        if allowed && registerIfAllowed { UIApplication.shared.registerForRemoteNotifications() }
    }

    /// Asked when an Easer goes online, the moment job alerts start to matter.
    func requestAlertsIfNeeded() async {
        let settings = await UNUserNotificationCenter.current().notificationSettings()
        guard settings.authorizationStatus == .notDetermined else {
            await refreshAlertStatus(registerIfAllowed: true)
            return
        }
        let granted = (try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge])) ?? false
        alertsAuthorized = granted
        alertsChecked = true
        if granted { UIApplication.shared.registerForRemoteNotifications() }
    }

    /// Called whenever Firebase hands over a token. Registered only for a signed-in Easer.
    func pushTokenChanged(_ token: String?) async {
        guard let token, phase == .signedIn, profile?.role == "assembler", token != registeredPushToken else { return }
        let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? ""
        do {
            try await api.call("POST", "/api/assembler/native-push-register", body: ["token": token, "platform": "ios", "appVersion": version])
            registeredPushToken = token
        } catch {
            // Retried the next time the app opens or the token changes.
        }
    }

    /// Before the session ends, so this phone stops receiving this Easer's jobs.
    private func unregisterPush() async {
        guard let token = registeredPushToken ?? PushRelay.shared.fcmToken, api.session != nil else { return }
        try? await api.call("DELETE", "/api/assembler/native-push-register", body: ["token": token])
    }
}
