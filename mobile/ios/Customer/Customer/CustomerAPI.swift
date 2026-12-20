import Foundation
import UIKit

/// The customer app's calls. Sign-in, the session and every request go through
/// the shared client (mobile/ios/Shared/APIClient.swift). The server is the
/// source of truth for every booking, status, price and rule shown here; the
/// app only renders its answers.
@MainActor
final class CustomerAPI: APIClient {

    // MARK: Sign-in by email code (api/customer/sign-in.js)

    func sendCode(to email: String) async throws {
        try await publicCall("POST", "/api/customer/sign-in", body: ["action": "send", "email": email])
    }

    func verify(email: String, code: String) async throws {
        let data = try await publicCall("POST", "/api/customer/sign-in", body: ["action": "verify", "email": email, "code": code])
        try adopt(tokenResponse: data)
    }

    func accountSummary() async throws -> AccountSummary {
        try await get("/api/customer/account", as: AccountSummary.self)
    }

    // MARK: Saved cards (api/customer/payment-methods.js)

    func savedCards() async throws -> [SavedCard] {
        try await get("/api/customer/payment-methods", as: SavedCardsEnvelope.self).cards
    }

    /// A SetupIntent for adding a card from Account.
    func addCardSecret() async throws -> String {
        let data = try await call("POST", "/api/customer/payment-methods", body: ["action": "add"])
        guard let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let secret = object["clientSecret"] as? String, !secret.isEmpty else {
            throw AppError(message: String(localized: "The card screen could not open. Try again."), status: 0)
        }
        return secret
    }

    func removeCard(_ id: String) async throws {
        try await call("DELETE", "/api/customer/payment-methods", body: ["paymentMethodId": id])
    }

    /// The account's saved cards for the payment sheet, or nil. Never stops a
    /// booking: without it the sheet simply asks for a card.
    func checkoutCustomer() async -> CheckoutCustomer? {
        guard session != nil,
              let data = try? await call("POST", "/api/customer/payment-methods", body: ["action": "checkout"]),
              let value = try? JSONDecoder().decode(CheckoutCustomer.self, from: data),
              !value.customerID.isEmpty, value.sessionSecret.hasPrefix("cuss_") else { return nil }
        return value
    }

    func inbox() async throws -> [InboxConversation] {
        try await get("/api/customer/inbox", as: InboxEnvelope.self).conversations
    }

    // MARK: Notifications (api/customer/push.js)

    func registerPush(token: String) async throws {
        let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? ""
        try await call("POST", "/api/customer/push", body: ["token": token, "platform": "ios", "appVersion": version])
    }

    func unregisterPush(token: String) async throws {
        try await call("DELETE", "/api/customer/push", body: ["token": token])
    }

    func registerTracker(ref: String, activityToken: String, fcmToken: String) async throws {
        try await call("POST", "/api/customer/push", body: ["ref": ref, "activityToken": activityToken, "fcmToken": fcmToken])
    }

    func deleteAccount() async throws {
        try await call("DELETE", "/api/customer/account")
    }

    // MARK: Bookings

    func bookings() async throws -> [BookingSummary] {
        try await get("/api/booking/customer-bookings", as: BookingsEnvelope.self).bookings
    }

    func booking(ref: String) async throws -> BookingDetail {
        let data = try await call("POST", "/api/booking/track", body: ["ref": ref])
        do {
            return try JSONDecoder().decode(BookingEnvelope.self, from: data).booking
        } catch {
            throw AppError(message: String(localized: "This booking could not be loaded right now. Pull down to try again."), status: 0)
        }
    }

    func reschedule(ref: String, date: String, time: String, proposalID: String? = nil) async throws {
        var body: [String: Any] = ["ref": ref, "date": date, "time": time]
        if let proposalID { body["proposalId"] = proposalID }
        try await call("POST", "/api/booking/reschedule", body: body)
    }

    func keepBookedTime(ref: String, proposalID: String) async throws {
        try await call("POST", "/api/booking/time-proposal", body: ["action": "decline", "ref": ref, "proposalId": proposalID])
    }

    /// A rating for a completed job (api/review.js, the same review the emailed link leaves).
    func review(ref: String, rating: Int, body: String) async throws {
        try await call("POST", "/api/review", body: ["ref": ref, "rating": rating, "body": body])
    }

    /// Approve or decline extra work. The server's own words come back either way.
    func answerChangeOrder(id: String, approve: Bool) async throws -> ServerVerdict {
        let data = try await call("POST", "/api/booking/change-order-approve", body: [
            "changeOrderId": id, "decision": approve ? "approve" : "decline",
        ])
        return try JSONDecoder().decode(ServerVerdict.self, from: data)
    }

    func tipQuote(ref: String) async throws -> TipQuote {
        let data = try await call("POST", "/api/booking/tip", body: ["ref": ref, "action": "quote"])
        return try JSONDecoder().decode(TipQuote.self, from: data)
    }

    func startTip(ref: String, cents: Int) async throws -> TipStart {
        let data = try await call("POST", "/api/booking/tip", body: ["ref": ref, "action": "send", "amountCents": cents])
        return try JSONDecoder().decode(TipStart.self, from: data)
    }

    func finishTip(ref: String, succeeded: Bool) async throws {
        try await call("POST", "/api/booking/tip", body: ["ref": ref, "action": succeeded ? "confirm" : "fail"])
    }

    func cancel(ref: String) async throws {
        try await call("POST", "/api/booking/guest-cancel", body: ["ref": ref])
    }

    // MARK: Booking (the same endpoints the website's booking page uses)

    func catalog() async throws -> BookingCatalog {
        let data = try await publicCall("GET", "/api/booking/catalog")
        do {
            return try JSONDecoder().decode(BookingCatalog.self, from: data)
        } catch {
            throw AppError(message: String(localized: "Services could not be loaded right now. Pull down to try again."), status: 0)
        }
    }

    /// The server's total and payment plan for an order. Nothing is booked.
    func preview(_ order: [String: Any]) async throws -> CheckoutPreview {
        let data = try await publicCall("POST", "/api/booking/promo-preview", body: order)
        do {
            return try JSONDecoder().decode(CheckoutPreview.self, from: data)
        } catch {
            throw AppError(message: String(localized: "The total could not be loaded right now. Try again."), status: 0)
        }
    }

    /// Whether gift card codes are taken at checkout (api/gift-cards/checkout.js GET).
    func giftCardsAccepting() async -> Bool {
        guard let data = try? await publicCall("GET", "/api/gift-cards/checkout"),
              let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return false }
        return object["acceptingCodes"] as? Bool ?? false
    }

    /// The offer running now, or nil.
    func currentOffer() async -> CurrentOffer? {
        guard let data = try? await publicCall("GET", "/api/promo") else { return nil }
        return (try? JSONDecoder().decode(CurrentOfferEnvelope.self, from: data))?.offer
    }

    func stripeKey() async throws -> String {
        let data = try await publicCall("GET", "/api/config/public-key")
        guard let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let key = object["publishableKey"] as? String, !key.isEmpty else {
            throw AppError(message: String(localized: "Card payments are not available right now. Try again in a minute."), status: 0)
        }
        return key
    }

    /// A card saved for later: future appointments and custom quotes.
    /// `reuse` is a card setup this app opened earlier and did not finish; the
    /// server hands it back instead of opening another.
    func cardSetup(name: String, email: String, purpose: String, date: String, reuse: String? = nil) async throws -> String {
        var body: [String: Any] = ["name": name, "email": email, "purpose": purpose, "date": date]
        if let reuse { body["setupClientSecret"] = reuse }
        let data = try await publicCall("POST", "/api/booking/setup-intent", body: body)
        guard let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let secret = object["clientSecret"] as? String, !secret.isEmpty else {
            throw AppError(message: String(localized: "The card screen could not open. Try again."), status: 0)
        }
        return secret
    }

    func createBooking(_ order: [String: Any]) async throws -> CreatedBooking {
        let data = try await publicCall("POST", "/api/booking", body: order)
        guard let created = try? JSONDecoder().decode(CreatedBooking.self, from: data), !created.ref.isEmpty else {
            throw AppError(message: String(localized: "The booking could not be confirmed. Check Bookings before trying again."), status: 0)
        }
        return created
    }

    /// Tells the server the card hold went through, so the booking confirms and dispatches.
    func confirmBooking(_ created: CreatedBooking) async throws {
        try await publicCall("POST", "/api/booking-confirmed", body: [
            "bookingId": created.bookingID, "guestMutationToken": created.guestToken,
        ])
    }

    // MARK: Messages

    func messages(ref: String) async throws -> [CustomerMessage] {
        try await get("/api/booking/message?as=customer&ref=" + Self.query(ref), as: CustomerMessagesEnvelope.self).messages
    }

    func send(_ text: String, ref: String) async throws {
        try await call("POST", "/api/booking/message", body: ["ref": ref, "body": text])
    }

    // MARK: Photos for the pro (api/booking/customer-photos.js)

    func photos(ref: String) async throws -> [BookingPhoto] {
        try await get("/api/booking/customer-photos?ref=" + Self.query(ref), as: BookingPhotosEnvelope.self).photos
    }

    func upload(_ image: UIImage, ref: String) async throws {
        guard let jpeg = PhotoPrep.jpeg(from: image) else {
            throw AppError(message: String(localized: "That photo is too large. Choose another."), status: 0)
        }
        try await call("POST", "/api/booking/customer-photos", body: [
            "ref": ref,
            "mimeType": "image/jpeg",
            "fileBase64": jpeg.base64EncodedString(),
        ])
    }
}
