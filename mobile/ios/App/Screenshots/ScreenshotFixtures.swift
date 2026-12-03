#if SCREENSHOT_FIXTURES
import Foundation

/// App Store screenshots only. mobile/ios/App/screenshots.yml compiles this file
/// with SCREENSHOT_FIXTURES set; App.xcodeproj, the project that ships, never
/// sees it. In that build the app's own requests are answered from
/// screenshot-fixtures.json, so the real screens are captured with sample jobs:
/// nobody signs in, no account is used and no live data is read or changed.
enum ScreenshotFixtures {
    static let userID = "00000000-0000-4000-8000-000000000001"

    /// A session that never expires, so the app opens signed in.
    static var session: AppSession {
        AppSession(accessToken: "screenshot", refreshToken: "screenshot", userID: userID,
                   expiresAt: Date().addingTimeInterval(365 * 24 * 3600), email: nil)
    }

    private static let routes: [String: Any] = {
        guard let url = Bundle.main.url(forResource: "screenshot-fixtures", withExtension: "json"),
              let data = try? Data(contentsOf: url),
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let routes = json["routes"] as? [String: Any] else { return [:] }
        return routes
    }()

    private static let dayFormat: DateFormatter = {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.timeZone = TimeZone(identifier: "America/Chicago")
        f.dateFormat = "yyyy-MM-dd"
        return f
    }()

    /// The answer for one request: the sample for its path, or a plain success.
    static func answer(for request: URLRequest) -> Data {
        let path = request.url?.path ?? ""
        let sample: Any = routes[path] ?? (["ok": true] as [String: Any])
        let value = resolve(sample)
        return (try? JSONSerialization.data(withJSONObject: value)) ?? Data("{}".utf8)
    }

    /// "@day+N" becomes a date N days from now; "@at-2d", "@at+18m" a timestamp.
    private static func resolve(_ value: Any) -> Any {
        if let dictionary = value as? [String: Any] { return dictionary.mapValues { resolve($0) } }
        if let array = value as? [Any] { return array.map { resolve($0) } }
        guard let text = value as? String, text.hasPrefix("@") else { return value }
        if text.hasPrefix("@day") {
            let days = Double(text.dropFirst(4)) ?? 0
            return dayFormat.string(from: Date().addingTimeInterval(days * 86_400))
        }
        if text.hasPrefix("@at"), let unit = text.last {
            let amount = Double(text.dropFirst(3).dropLast()) ?? 0
            let seconds: Double = unit == "m" ? 60 : (unit == "h" ? 3_600 : 86_400)
            return ISO8601DateFormatter().string(from: Date().addingTimeInterval(amount * seconds))
        }
        return value
    }
}

/// Answers every request of the screenshot build from ScreenshotFixtures.
final class ScreenshotFixtureProtocol: URLProtocol {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        guard let url = request.url,
              let response = HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1",
                                             headerFields: ["Content-Type": "application/json"]) else {
            client?.urlProtocol(self, didFailWithError: URLError(.badURL))
            return
        }
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: ScreenshotFixtures.answer(for: request))
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}
#endif
