import Foundation
import CoreLocation
import MapKit
import Security
import UIKit

// Location on the way (owner, 2026-12-22). Optional and chosen by the Easer: from
// the Start travel tap until check-in, for one job at a time. Only the newest fix
// is held, in memory, and only it is sent; no position of the Easer's is ever
// written to the phone.
//
// The server owns every rule (api/_en-route-location.js): whether a share may run,
// for how long, how often a phone posts and how far it must move first. The rules
// arrive in the start reply; this file holds no numbers of its own and only ever
// stops sooner than the server would. Points carry the share's own token
// (X-AAE-Trip-Token) through URLSession.shared and never the sign-in, so a post
// from the background can neither refresh nor end the Easer's session.
//
// Dispatch, tiers, reliability and pay never read what this sends
// (scripts/test-en-route-location.mjs).

/// How a phone posts, from the server (EN_ROUTE_CLIENT_RULES). Every field is
/// required: a reply without all of them starts nothing.
struct EnRouteRules: Codable, Equatable {
    let minIntervalSeconds: Double
    let minMoveMetres: Double
    let heartbeatSeconds: Double
    let etaRefreshSeconds: Double
    let maxAccuracyMetres: Double
    let maxMinutes: Double
    let staleAfterSeconds: Double

    var usable: Bool {
        [minIntervalSeconds, minMoveMetres, heartbeatSeconds, etaRefreshSeconds, maxAccuracyMetres, maxMinutes, staleAfterSeconds]
            .allSatisfy { $0.isFinite && $0 > 0 }
    }
}

/// The server's answer to a start (api/booking/en-route-location.js): the share's
/// token, when it ends, the rules, and the job's own position for the route time.
struct EnRouteStartReply: Decodable {
    let sharing: Bool
    let reason: String?
    let token: String?
    let endsAt: String?
    let rules: EnRouteRules?
    let destination: CLLocationCoordinate2D?

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: DynamicKey.self)
        sharing = c.bool("sharing") ?? false
        reason = c.string("reason")
        token = c.string("token")
        endsAt = c.string("endsAt")
        rules = try? c.decodeIfPresent(EnRouteRules.self, forKey: DynamicKey("rules"))
        if let place = try? c.nestedContainer(keyedBy: DynamicKey.self, forKey: DynamicKey("destination")),
           let lat = place.number("lat"), let lng = place.number("lng") {
            destination = CLLocationCoordinate2D(latitude: lat, longitude: lng)
        } else {
            destination = nil
        }
    }
}

@MainActor
final class EnRouteSharer: NSObject, ObservableObject, CLLocationManagerDelegate {
    static let shared = EnRouteSharer()

    enum Blocked: Equatable { case locationOff, preciseOff }
    /// What the job screen shows, and which job it is about.
    enum State: Equatable {
        case idle
        case starting(String)
        case sharing(String)
        case blocked(String, Blocked)
        case timeLimit(String)
    }
    enum StopReason: Equatable {
        case arrived, jobChanged, serverStopped, stoppedByEaser, turnedOff, signedOut, timeLimit, replaced, permission
    }

    /// Statuses after On the way. A list still reading "confirmed" is not trusted
    /// to end a share (a refresh that began before the tap can say it); the server
    /// ends a real change at the next point. Same rule as assets/js/en-route-share.js.
    private static let pastOnTheWay: Set<String> = ["arrived", "in_progress", "completed", "cancelled", "declined", "refunded"]

    @Published private(set) var state: State = .idle
    /// The job shared now, once the server has opened its share.
    private(set) var bookingID: String?

    private let manager = CLLocationManager()
    private var activity: CLBackgroundActivitySession?
    private var armedFor: String?
    private var token: String?
    private var endsAt: Date?
    private var rules: EnRouteRules?
    private var destination: CLLocationCoordinate2D?
    private var address: String?
    private var geocodeTried = false
    private var updates: Task<Void, Never>?
    private var ticker: Task<Void, Never>?
    private var inFlight: Task<Void, Never>?
    private var sending: Int?
    private var sendCount = 0
    /// The one fix held: the newest. There is no list of them.
    private var latest: CLLocation?
    private var stationary = false
    private var lastSentAt: Date?
    private var lastSentPosition: CLLocationCoordinate2D?
    private var lastAttemptAt: Date?
    private var eta: (seconds: TimeInterval, at: Date)?
    private var etaAskedAt: Date?
    private var authWaiters: [CheckedContinuation<Void, Never>] = []

    private override init() {
        super.init()
        manager.delegate = self
    }

    private var authorized: Bool {
        switch manager.authorizationStatus {
        case .authorizedWhenInUse, .authorizedAlways: return true
        default: return false
        }
    }

    private var canShareNow: Bool { authorized && manager.accuracyAuthorization == .fullAccuracy }

    func isSharing(_ jobID: String) -> Bool { bookingID == jobID }

    // MARK: Starting (foreground taps only)

    /// The Start travel tap, before the request. A when-in-use app keeps getting
    /// locations in the background only through a session made while it is on
    /// screen, and the Easer often opens Maps before the request returns.
    func arm(for job: EaserJob) {
        arm(job.id)
    }

    private func arm(_ jobID: String) {
        #if SCREENSHOT_FIXTURES
        return
        #else
        guard UIApplication.shared.applicationState == .active, canShareNow else { return }
        if activity == nil { activity = CLBackgroundActivitySession() }
        armedFor = jobID
        #endif
    }

    /// On the way was not saved, or the share did not open: the session made at the tap goes.
    func disarm(_ jobID: String) {
        if armedFor == jobID { armedFor = nil }
        guard bookingID == nil else { return }
        activity?.invalidate()
        activity = nil
        if state == .starting(jobID) { state = .idle }
    }

    /// Location permission for a share the Easer chose, asked only while the app
    /// is on screen. False when it cannot be used; the job screen then names the
    /// setting that is off.
    func prepare(_ jobID: String) async -> Bool {
        #if SCREENSHOT_FIXTURES
        return false
        #else
        if manager.authorizationStatus == .notDetermined {
            guard UIApplication.shared.applicationState == .active else { disarm(jobID); return false }
            state = .starting(jobID)
            manager.requestWhenInUseAuthorization()
            await authorizationAnswer()
            if manager.authorizationStatus == .notDetermined { disarm(jobID); state = .idle; return false }
        }
        guard authorized else {
            disarm(jobID)
            state = .blocked(jobID, .locationOff)
            return false
        }
        guard manager.accuracyAuthorization == .fullAccuracy else {
            disarm(jobID)
            state = .blocked(jobID, .preciseOff)
            return false
        }
        if bookingID != jobID { state = .starting(jobID) }
        // Permission given just now, at a tap: the session is made while still on screen.
        arm(jobID)
        return true
        #endif
    }

    /// The server opened the share. True once it runs on this phone.
    @discardableResult
    func begin(jobID: String, reply: EnRouteStartReply, address: String?) -> Bool {
        #if SCREENSHOT_FIXTURES
        return false
        #else
        guard reply.sharing, let token = reply.token, !token.isEmpty,
              let rules = reply.rules, rules.usable,
              let until = Format.timestamp(reply.endsAt), until > Date() else {
            disarm(jobID)
            if reply.reason == "time_limit" { state = .timeLimit(jobID) }
            return false
        }
        guard canShareNow else {
            disarm(jobID)
            state = .blocked(jobID, authorized ? .preciseOff : .locationOff)
            Task { _ = await self.confirmStop(token: token, attempts: 3) }
            return false
        }
        if let current = bookingID, current != jobID {
            // One job at a time: the other share ends here and on the server, and
            // the session made at this tap carries on for the new one.
            let kept = activity
            activity = nil
            end(.replaced, tellServer: true)
            activity = kept
        }
        if activity == nil {
            // Without the tap's session iOS gives a background app no locations.
            guard UIApplication.shared.applicationState == .active else {
                disarm(jobID)
                Task { _ = await self.confirmStop(token: token, attempts: 3) }
                return false
            }
            activity = CLBackgroundActivitySession()
        }
        armedFor = nil
        bookingID = jobID
        self.token = token
        endsAt = until
        self.rules = rules
        self.address = address
        if let place = reply.destination { destination = place }
        if state != .sharing(jobID) { state = .starting(jobID) }
        EnRouteVault.save(EnRouteVault.Record(
            bookingID: jobID, token: token, endsAt: until, rules: rules,
            destinationLat: destination?.latitude, destinationLng: destination?.longitude
        ))
        run(jobID)
        return true
        #endif
    }

    /// At launch: a share iOS relaunched the app for carries on. Before the first
    /// unlock the Keychain cannot be read, and nothing is touched.
    func resumeAfterRelaunch() {
        #if SCREENSHOT_FIXTURES
        return
        #else
        guard bookingID == nil, case .found(let record) = EnRouteVault.load() else { return }
        guard record.endsAt > Date(), record.rules.usable else { EnRouteVault.clear(); return }
        guard canShareNow else {
            EnRouteVault.clear()
            Task { _ = await self.confirmStop(token: record.token, attempts: 3) }
            return
        }
        activity = CLBackgroundActivitySession()
        bookingID = record.bookingID
        token = record.token
        endsAt = record.endsAt
        rules = record.rules
        if let lat = record.destinationLat, let lng = record.destinationLng {
            destination = CLLocationCoordinate2D(latitude: lat, longitude: lng)
        }
        geocodeTried = true
        state = .starting(record.bookingID)
        run(record.bookingID)
        #endif
    }

    // MARK: Running

    private func run(_ id: String) {
        updates?.cancel()
        ticker?.cancel()
        updates = Task {
            do {
                for try await update in CLLocationUpdate.liveUpdates(.automotiveNavigation) {
                    if Task.isCancelled || self.bookingID != id { return }
                    self.handle(update, for: id)
                }
            } catch {
                // The stream ended. The ticker still keeps the heartbeat and the end time.
            }
        }
        ticker = Task {
            while !Task.isCancelled, self.bookingID == id, let every = self.rules?.minIntervalSeconds {
                try? await Task.sleep(for: .seconds(every))
                if Task.isCancelled || self.bookingID != id { return }
                self.tick(id)
            }
        }
    }

    private func handle(_ update: CLLocationUpdate, for id: String) {
        if let until = endsAt, Date() >= until { end(.timeLimit); return }
        let still: Bool
        if #available(iOS 18.0, *) {
            if update.authorizationDenied || update.authorizationDeniedGlobally || update.authorizationRestricted {
                block(.locationOff)
                return
            }
            if update.accuracyLimited {
                block(.preciseOff)
                return
            }
            still = update.stationary
        } else {
            // iOS 17 reports a change of permission through the delegate below.
            still = update.isStationary
        }
        let justStopped = still && !stationary
        stationary = still
        if let fix = update.location, fix.horizontalAccuracy >= 0 { latest = fix }
        sendIfDue(justStopped: justStopped)
    }

    private func tick(_ id: String) {
        guard bookingID == id else { return }
        if let until = endsAt, Date() >= until { end(.timeLimit); return }
        sendIfDue(justStopped: false)
    }

    /// The server's rule, applied to the newest fix: never sooner than the minimum
    /// interval, then after enough movement or on stopping, and always once per heartbeat.
    private func sendIfDue(justStopped: Bool) {
        guard let id = bookingID, let token = token, let rules = rules, let fix = latest, sending == nil else { return }
        let now = Date()
        if let tried = lastAttemptAt, now.timeIntervalSince(tried) < rules.minIntervalSeconds { return }
        let sinceSent = lastSentAt.map { now.timeIntervalSince($0) } ?? .infinity
        let moved = lastSentPosition.map { fix.distance(from: CLLocation(latitude: $0.latitude, longitude: $0.longitude)) } ?? .infinity
        let heartbeat = sinceSent >= rules.heartbeatSeconds
        guard heartbeat || (sinceSent >= rules.minIntervalSeconds && (moved >= rules.minMoveMetres || justStopped)) else { return }
        if fix.horizontalAccuracy > rules.maxAccuracyMetres && !heartbeat { return }
        // Still, by the system's own reading: the newest fix is where the phone is now.
        let age = stationary && heartbeat ? 0 : max(0, now.timeIntervalSince(fix.timestamp))
        sendCount += 1
        let serial = sendCount
        sending = serial
        lastAttemptAt = now
        inFlight = Task {
            await self.send(fix, age: age, for: id, token: token, at: now)
            if self.sending == serial { self.sending = nil }
        }
    }

    /// One point. Nothing is queued: offline, a 5xx or a 429 waits for the next fix.
    private func send(_ fix: CLLocation, age: TimeInterval, for id: String, token: String, at now: Date) async {
        await refreshEstimate(from: fix, now: now)
        guard bookingID == id, self.token == token else { return }
        var body: [String: Any] = [
            "action": "point",
            "lat": fix.coordinate.latitude,
            "lng": fix.coordinate.longitude,
            "accuracy": fix.horizontalAccuracy,
            "fixAgeSeconds": Int((age + max(0, Date().timeIntervalSince(now))).rounded()),
            "client": "ios",
        ]
        if let seconds = etaSeconds(at: Date()) { body["etaSeconds"] = seconds }
        let (status, reply) = await post(body, token: token)
        guard bookingID == id, self.token == token else { return }
        switch status {
        case 200...299:
            if (reply?["sharing"] as? Bool) == false { end(.serverStopped); return }
            if let until = Format.timestamp(reply?["endsAt"] as? String), let current = endsAt, until < current { endsAt = until }
            guard (reply?["stored"] as? Bool) == true else { return }
            lastSentAt = now
            lastSentPosition = fix.coordinate
            // "Sharing" only once the server has stored a point (Article 16).
            state = .sharing(id)
        case 401, 403, 404, 410:
            end((reply?["reason"] as? String) == "time_limit" ? .timeLimit : .serverStopped)
        case 429:
            lastSentAt = now
        default:
            break
        }
    }

    /// The phone's own route time to the job, asked of Maps no more often than the
    /// server allows. The job's position is the server's; without it, one lookup of
    /// the address.
    private func refreshEstimate(from fix: CLLocation, now: Date) async {
        guard let rules = rules else { return }
        if let asked = etaAskedAt, now.timeIntervalSince(asked) < rules.etaRefreshSeconds { return }
        etaAskedAt = now
        if destination == nil, !geocodeTried, let address = address, !address.isEmpty {
            geocodeTried = true
            destination = try? await CLGeocoder().geocodeAddressString(address).first?.location?.coordinate
        }
        guard let place = destination else { return }
        let request = MKDirections.Request()
        request.source = MKMapItem(placemark: MKPlacemark(coordinate: fix.coordinate))
        request.destination = MKMapItem(placemark: MKPlacemark(coordinate: place))
        request.transportType = .automobile
        request.departureDate = now
        if let response = try? await MKDirections(request: request).calculateETA() {
            eta = (response.expectedTravelTime, Date())
        }
    }

    /// Seconds to the job from now, while the route time is recent.
    private func etaSeconds(at now: Date) -> Int? {
        guard let estimate = eta, let rules = rules else { return nil }
        let age = now.timeIntervalSince(estimate.at)
        guard age >= 0, age <= rules.staleAfterSeconds else { return nil }
        return max(0, Int((estimate.seconds - age).rounded()))
    }

    /// One request to the share endpoint with the share's own token, never the sign-in.
    private func post(_ body: [String: Any], token: String) async -> (Int, [String: Any]?) {
        guard let url = URL(string: Site.base.absoluteString + "/api/booking/en-route-location") else { return (0, nil) }
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.timeoutInterval = 20
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.setValue(token, forHTTPHeaderField: "X-AAE-Trip-Token")
        request.httpBody = try? JSONSerialization.data(withJSONObject: body)
        guard let result = try? await URLSession.shared.data(for: request),
              let http = result.1 as? HTTPURLResponse else { return (0, nil) }
        return (http.statusCode, (try? JSONSerialization.jsonObject(with: result.0)) as? [String: Any])
    }

    // MARK: Stopping

    /// Stops on this phone at once: the updates, the background session, the token,
    /// the fix and the saved share all go. tellServer also ends the share on the
    /// server with its own token, which needs no sign-in.
    func end(_ reason: StopReason, tellServer: Bool = false) {
        let id = bookingID ?? armedFor
        let token = self.token
        updates?.cancel()
        updates = nil
        ticker?.cancel()
        ticker = nil
        activity?.invalidate()
        activity = nil
        bookingID = nil
        armedFor = nil
        self.token = nil
        endsAt = nil
        rules = nil
        destination = nil
        address = nil
        geocodeTried = false
        latest = nil
        stationary = false
        lastSentAt = nil
        lastSentPosition = nil
        lastAttemptAt = nil
        eta = nil
        etaAskedAt = nil
        sending = nil
        EnRouteVault.clear()
        if reason == .timeLimit, let id { state = .timeLimit(id) } else { state = .idle }
        if tellServer, let token { Task { _ = await self.confirmStop(token: token, attempts: 3) } }
    }

    /// Stop sharing, turning it off and signing out. Ends here first, waits for a
    /// point already on its way, then ends the share on the server, so no point
    /// lands after the stop. True once the server confirmed it; false when it
    /// did not, or when this phone held no share to stop. Turning it off and
    /// signing out try once: the server ends those shares by itself.
    @discardableResult
    func stopAndClear(_ reason: StopReason) async -> Bool {
        let token = self.token
        let pending = inFlight
        end(reason)
        await pending?.value
        guard let token else { return false }
        return await confirmStop(token: token, attempts: reason == .signedOut || reason == .turnedOff ? 1 : 3)
    }

    /// Ends the share on the server with its own token, trying again after a
    /// dropped request or a server error. True once the server took the stop or
    /// no longer has the share.
    private func confirmStop(token: String, attempts: Int) async -> Bool {
        for attempt in 0..<max(1, attempts) {
            if attempt > 0 { try? await Task.sleep(for: .seconds(Double(attempt * 2))) }
            let (status, _) = await post(["action": "stop"], token: token)
            if (200...299).contains(status) || [401, 403, 404, 410].contains(status) { return true }
        }
        return false
    }

    /// Location or Precise Location was turned off while sharing.
    private func block(_ why: Blocked) {
        guard let id = bookingID else { return }
        let token = self.token
        let pending = inFlight
        end(.permission)
        state = .blocked(id, why)
        if let token {
            Task {
                await pending?.value
                _ = await self.confirmStop(token: token, attempts: 3)
            }
        }
    }

    /// After a fresh job list, never the saved copy from the last launch.
    func reconcile(with jobs: [EaserJob]) {
        if let id = bookingID {
            let job = jobs.first { $0.id == id }
            if job == nil || job?.isHelper == true || Self.pastOnTheWay.contains(job?.status ?? "") { end(.jobChanged) }
        }
        switch state {
        case .blocked(let id, _), .timeLimit(let id):
            if jobs.first(where: { $0.id == id })?.status != "en_route" { state = .idle }
        default:
            break
        }
    }

    /// Back on screen: a setting turned back on clears the block; one turned off
    /// while sharing ends the share.
    func recheckPermission() {
        if case .blocked = state, canShareNow { state = .idle }
        if bookingID != nil, !canShareNow { block(authorized ? .preciseOff : .locationOff) }
    }

    // MARK: Permission answers

    private func authorizationAnswer() async {
        guard manager.authorizationStatus == .notDetermined else { return }
        Task {
            try? await Task.sleep(for: .seconds(45))
            self.answerWaiters()
        }
        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            authWaiters.append(continuation)
        }
    }

    private func answerWaiters() {
        let waiting = authWaiters
        authWaiters = []
        waiting.forEach { $0.resume() }
    }

    nonisolated func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
        Task { @MainActor in self.authorizationChanged() }
    }

    private func authorizationChanged() {
        guard manager.authorizationStatus != .notDetermined else { return }
        answerWaiters()
        guard bookingID != nil else { return }
        if !authorized {
            block(.locationOff)
        } else if manager.accuracyAuthorization != .fullAccuracy {
            block(.preciseOff)
        }
    }
}

/// The share running now, in the Keychain so a relaunch can carry it on: the job,
/// the share's token, when it ends, the rules and the job's own position. Never a
/// fix of the Easer's.
private enum EnRouteVault {
    struct Record: Codable {
        let bookingID: String
        let token: String
        let endsAt: Date
        let rules: EnRouteRules
        let destinationLat: Double?
        let destinationLng: Double?
    }

    enum Read { case found(Record), empty, unreadable }

    private static let service = "com.assembleatease.easer.enroute"
    private static let account = "current"

    static func load() -> Read {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        var result: AnyObject?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        if status == errSecInteractionNotAllowed { return .unreadable }
        guard status == errSecSuccess, let data = result as? Data,
              let record = try? JSONDecoder().decode(Record.self, from: data) else { return .empty }
        return .found(record)
    }

    static func save(_ record: Record) {
        clear()
        guard let data = try? JSONEncoder().encode(record) else { return }
        let item: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecValueData as String: data,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        ]
        SecItemAdd(item as CFDictionary, nil)
    }

    static func clear() {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
        SecItemDelete(query as CFDictionary)
    }
}
