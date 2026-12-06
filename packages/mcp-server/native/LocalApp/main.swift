import AppKit
import Security
import SwiftUI

private enum ApprovalKeychain {
    private static let service = "com.mcp-macos-apps.local-app.approvals"
    private static let account = "approval-store-v1"
    private static let maximumBytes = 60 * 1024

    private static var query: [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecAttrSynchronizable as String: false
        ]
    }

    private static func marker() throws -> URL {
        let directory = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("MCPmacosApps", isDirectory: true)
        try FileManager.default.createDirectory(
            at: directory, withIntermediateDirectories: true,
            attributes: [.posixPermissions: 0o700])
        return directory.appendingPathComponent("approval-keychain-created")
    }

    static func load() throws -> [String: Any] {
        SecKeychainSetUserInteractionAllowed(false)
        var attributes = query
        attributes[kSecReturnData as String] = true
        var result: CFTypeRef?
        let status = SecItemCopyMatching(attributes as CFDictionary, &result)
        if status == errSecItemNotFound {
            let markerURL = try marker()
            guard !FileManager.default.fileExists(atPath: markerURL.path) else {
                throw failure("Approval item is missing. Restore it or reset approvals as described in the README.")
            }
            try Data("created".utf8).write(to: markerURL, options: [.atomic])
            let empty: [String: Any] = ["version": 1, "approvals": []]
            let data = try JSONSerialization.data(withJSONObject: empty)
            var item = query
            item[kSecValueData as String] = data
            let added = SecItemAdd(item as CFDictionary, nil)
            guard added == errSecSuccess else { throw failure("Could not create approval item (\(added)).") }
            return empty
        }
        guard status == errSecSuccess else {
            throw failure("Cannot read approval item (\(status)). Unlock the login Keychain and check app access.")
        }
        guard let data = result as? Data, data.count <= maximumBytes else {
            throw failure("Approval item is invalid or too large.")
        }
        do {
            guard let value = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
                throw failure("Approval item is invalid or too large.")
            }
            return value
        } catch {
            throw failure("Approval item is invalid or too large.")
        }
    }

    static func save(_ value: [String: Any]) throws {
        SecKeychainSetUserInteractionAllowed(false)
        let data = try JSONSerialization.data(withJSONObject: value)
        guard data.count <= maximumBytes else { throw failure("Approval item is too large.") }
        let status = SecItemUpdate(query as CFDictionary, [kSecValueData as String: data] as CFDictionary)
        guard status == errSecSuccess else {
            throw failure("Cannot save approval item (\(status)). Revocation may not survive restart.")
        }
    }

    private static func failure(_ message: String) -> NSError {
        NSError(domain: "MCPmacosApps.Keychain", code: 1,
                userInfo: [NSLocalizedDescriptionKey: "Keychain: \(message)"])
    }
}

struct Pending: Decodable, Identifiable {
    let id: String
    let clientName: String
    let clientId: String
    let redirectUri: String
    let resource: String
    let expiresAt: Double
}

struct Grant: Decodable, Identifiable {
    let grantId: String
    let clientId: String
    let clientName: String
    let permissions: [String: String]
    let expiresAt: Double
    let sessionId: String?
    var id: String { grantId }
}

struct PendingExchange: Decodable, Identifiable {
    let id: String
    let clientId: String
    let clientName: String
    let redirectUri: String
    let permissions: [String: String]
    let expiresAt: Double
}

struct WriteRequest: Decodable, Identifiable {
    let id: String
    let grantId: String
    let clientId: String
    let action: String
    let details: String
    let expiresAt: Double
}

struct Snapshot: Decodable {
    let resource: String
    let ceiling: [String: String]
    let pending: [Pending]
    let confirmations: [WriteRequest]
    let awaitingExchange: [PendingExchange]
    let grants: [Grant]
}

struct WriteConfirmationView: View {
    @ObservedObject var service: Service
    let request: WriteRequest
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("Review consequential operation").font(.title2)
            Text("Client: \(request.clientId)")
            Text("Operation: \(request.action)")
            ScrollView {
                Text(verbatim: request.details)
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            .frame(height: 200)
            HStack {
                Button("Deny") { decide(false) }
                Spacer()
                Button("Allow once") { decide(true) }
            }
        }
        .padding()
        .frame(width: 620)
    }

    private func decide(_ confirmed: Bool) {
        service.send(["id": UUID().uuidString, "type": "confirm-write",
                      "confirmationId": request.id, "confirmed": confirmed])
        dismiss()
    }
}

struct Reply: Decodable {
    let id: String?
    let type: String?
    let ok: Bool?
    let error: String?
    let message: String?
    let result: Snapshot?
}

@MainActor
final class Service: ObservableObject {
    @Published var snapshot: Snapshot?
    @Published var status = "Starting local service..."
    private let process = Process()
    private let input = Pipe()
    private let output = Pipe()
    private var buffer = Data()
    private var timer: Timer?
    private var snapshotPending = false
    private var started = false
    private var storageFailed = false

    // Clears all of this app's privacy grants, e.g. stale entries from a differently signed build.
    func resetPermissions() {
        guard let bundleID = Bundle.main.bundleIdentifier else {
            status = "Cannot reset permissions: missing bundle identifier."
            return
        }
        let tccutil = Process()
        tccutil.executableURL = URL(fileURLWithPath: "/usr/bin/tccutil")
        tccutil.arguments = ["reset", "All", bundleID]
        do {
            try tccutil.run()
            tccutil.waitUntilExit()
            status = tccutil.terminationStatus == 0
                ? "macOS permissions reset for \(bundleID). Run the probes again."
                : "tccutil failed (exit \(tccutil.terminationStatus))."
        } catch {
            status = "Cannot run tccutil: \(error.localizedDescription)"
        }
    }

    // Service diagnostics go to ~/Library/Logs/MCPmacosApps/service.log (owner-only).
    private static func serviceLog() -> FileHandle? {
        let manager = FileManager.default
        guard let library = manager.urls(for: .libraryDirectory, in: .userDomainMask).first else {
            return nil
        }
        let directory = library.appendingPathComponent("Logs/MCPmacosApps")
        let file = directory.appendingPathComponent("service.log")
        do {
            try manager.createDirectory(
                at: directory, withIntermediateDirectories: true,
                attributes: [.posixPermissions: 0o700])
            if !manager.fileExists(atPath: file.path) {
                manager.createFile(
                    atPath: file.path, contents: nil, attributes: [.posixPermissions: 0o600])
            }
            let handle = try FileHandle(forWritingTo: file)
            try handle.seekToEnd()
            return handle
        } catch {
            return nil
        }
    }

    func start() {
        guard !started else { return }
        started = true
        let executable = Bundle.main.bundleURL
            .appendingPathComponent("Contents/MacOS/mcp-app-service")
        process.executableURL = executable
        process.standardInput = input
        process.standardOutput = output
        process.standardError = Self.serviceLog() ?? FileHandle.standardError
        output.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            Task { @MainActor in
                self?.receive(data)
            }
        }
        process.terminationHandler = { [weak self] child in
            let result = child.terminationStatus
            Task { @MainActor in
                self?.timer?.invalidate()
                if self?.status.hasPrefix("Keychain:") != true &&
                    self?.status.hasPrefix("Approval storage") != true {
                    self?.status = "Local service stopped (exit \(result))."
                }
                self?.snapshot = nil
            }
        }
        do {
            try process.run()
            timer = Timer.scheduledTimer(withTimeInterval: 2, repeats: true) { [weak self] _ in
                Task { @MainActor in self?.refresh() }
            }
        } catch {
            status = "Could not start local service: \(error.localizedDescription)"
        }
    }

    func refresh() {
        guard !snapshotPending && process.isRunning else { return }
        snapshotPending = true
        send(["id": "snapshot", "type": "snapshot"])
    }

    func send(_ command: [String: Any]) {
        guard process.isRunning else {
            if !storageFailed { status = "Local service is not running." }
            return
        }
        do {
            var data = try JSONSerialization.data(withJSONObject: command)
            data.append(0x0a)
            try input.fileHandleForWriting.write(contentsOf: data)
        } catch {
            status = "Could not send request: \(error.localizedDescription)"
        }
    }

    private func receive(_ data: Data) {
        guard !data.isEmpty else { return }
        buffer.append(data)
        while let end = buffer.firstIndex(of: 0x0a) {
            let line = Data(buffer[..<end])
            buffer.removeSubrange(...end)
            do {
                if let request = try JSONSerialization.jsonObject(with: line) as? [String: Any],
                   request["type"] as? String == "approval-storage" {
                    handleStorage(request)
                    continue
                }
                let reply = try JSONDecoder().decode(Reply.self, from: line)
                if reply.type == "ready" {
                    status = "Running"
                    refresh()
                } else if reply.type == "storage-error" {
                    if !storageFailed { status = reply.error ?? "Approval storage failed." }
                    storageFailed = true
                } else if reply.id == "snapshot" {
                    snapshotPending = false
                    if let result = reply.result { snapshot = result }
                    if let error = reply.error, !storageFailed { status = error }
                } else if reply.ok == false {
                    if !storageFailed { status = reply.error ?? "The request failed." }
                } else {
                    if !storageFailed { status = reply.message ?? "Running" }
                    refresh()
                }

            } catch {
                status = "Invalid response from local service."
            }
        }
        if buffer.count > 1024 * 1024 {
            status = "Local service sent an oversized response."
            process.terminate()
        }
    }

    private func handleStorage(_ request: [String: Any]) {
        guard let id = request["id"] as? String, id.count <= 128,
              let operation = request["operation"] as? String else {
            status = "Invalid Keychain storage request."
            process.terminate()
            return
        }
        do {
            var response: [String: Any] = ["id": id, "type": "storage-result", "ok": true]
            if operation == "load" {
                response["value"] = try ApprovalKeychain.load()
            } else if operation == "save", let value = request["value"] as? [String: Any] {
                try ApprovalKeychain.save(value)
            } else {
                throw NSError(domain: "MCPmacosApps.Keychain", code: 1,
                              userInfo: [NSLocalizedDescriptionKey: "Invalid Keychain storage request."])
            }
            send(response)
        } catch {
            storageFailed = true
            status = "\(error.localizedDescription) Access stopped; restart after recovery."
            send(["id": id, "type": "storage-result", "ok": false,
                  "error": String(error.localizedDescription.prefix(512))])
        }
    }

    func stop() {
        timer?.invalidate()
        try? input.fileHandleForWriting.close()
    }
}

struct ApprovalView: View {
    @ObservedObject var service: Service
    let request: Pending
    let ceiling: [String: String]
    @Environment(\.dismiss) private var dismiss
    @State private var permissions: [String: String] = [:]
    @State private var durationHours = 24
    private let apps = ["calendar", "reminders", "contacts", "photos", "notes",
                        "messages", "mail", "safari"]

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("Review connection").font(.title2)
            Text("Client name (unverified): \(request.clientName)")
            Text("Client ID: \(request.clientId)").textSelection(.enabled)
            Text("Redirect: \(request.redirectUri)").textSelection(.enabled)
            Picker("Approval duration", selection: $durationHours) {
                Text("24 hours").tag(24)
                Text("7 days").tag(168)
                Text("30 days").tag(720)
            }
            Text("Access tokens last up to one hour. Approval persists until expiry or revocation.")
            Text("One approval supports up to 8 sessions. All apps start off.")
            HStack {
                Button("All allowed: read") { setAll("read") }
                Button("All allowed: read/write") { setAll("readwrite") }
                Button("All off") { permissions = [:] }
            }
            ForEach(apps, id: \.self) { app in
                HStack {
                    Text(app.capitalized).frame(width: 110, alignment: .leading)
                    Picker(app, selection: Binding(
                        get: { permissions[app] ?? "off" },
                        set: { permissions[app] = $0 }
                    )) {
                        Text("Off").tag("off")
                        if ceiling[app] != "off" { Text("Read").tag("read") }
                        if ceiling[app] == "readwrite" { Text("Read/write").tag("readwrite") }
                    }
                    .labelsHidden()
                    .pickerStyle(.segmented)
                }
            }
            HStack {
                Button("Deny") {
                    service.send(["id": UUID().uuidString, "type": "decide", "approvalId": request.id])
                    dismiss()
                }
                Spacer()
                Button("Approve session") {
                    service.send(["id": UUID().uuidString, "type": "decide",
                                  "approvalId": request.id, "grant": permissions,
                                  "durationHours": durationHours])
                    dismiss()
                }
            }
        }
        .padding()
        .frame(width: 620)
    }

    private func setAll(_ requested: String) {
        for app in apps {
            let limit = ceiling[app] ?? "off"
            permissions[app] = limit == "off" ? "off" :
                (requested == "readwrite" && limit == "readwrite" ? "readwrite" : "read")
        }
    }
}

struct ContentView: View {
    @ObservedObject var service: Service
    @State private var selected: Pending?
    @State private var selectedWrite: WriteRequest?
    @State private var probeApp = "notes"
    @State private var confirmReset = false

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                Text("MCPmacosApps").font(.title)
                Text("Experimental prototype: macOS permission attribution and signing are not verified. Do not use with private data.")
                Text(service.status)
                if let snapshot = service.snapshot {
                    Text("Server: \(snapshot.resource)").textSelection(.enabled)
                    Text("Clients and their names are not verified. Approve only connections you initiated.")
                    Text("Permission probe: requests macOS access without reading personal content.")
                    HStack {
                        Picker("App", selection: $probeApp) {
                            ForEach(["notes", "messages", "calendar", "reminders", "contacts", "photos"], id: \.self) {
                                Text($0.capitalized).tag($0)
                            }
                        }
                        Button("Run permission probe") {
                            service.send(["id": UUID().uuidString, "type": "probe", "app": probeApp])
                        }
                        Button("Reset macOS permissions…") { confirmReset = true }
                            .confirmationDialog(
                                "Reset macOS permissions?",
                                isPresented: $confirmReset
                            ) {
                                Button("Reset", role: .destructive) { service.resetPermissions() }
                            } message: {
                                Text("Removes all of this app's grants (Automation, Calendars, Reminders, Contacts, Photos). macOS will ask again on next use.")
                            }
                    }
                    HStack {
                        Text("Pending requests").font(.headline)
                        Spacer()
                        Button("Refresh") { service.refresh() }
                    }
                    if snapshot.pending.isEmpty { Text("None") }
                    ForEach(snapshot.pending) { request in
                        HStack {
                            Text(request.clientName)
                            Spacer()
                            Button("Review") { selected = request }
                        }
                    }
                    Divider()
                    Text("Operations awaiting confirmation").font(.headline)
                    if snapshot.confirmations.isEmpty { Text("None") }
                    ForEach(snapshot.confirmations) { request in
                        HStack {
                            Text("\(request.action) - client \(request.clientId)")
                            Spacer()
                            Button("Review") { selectedWrite = request }
                        }
                    }
                    Divider()
                    HStack {
                        Text("Approved sessions").font(.headline)
                        Spacer()
                        Button("Revoke all") {
                            service.send(["id": UUID().uuidString, "type": "revoke-all"])
                        }
                    }
                    if snapshot.grants.isEmpty && snapshot.awaitingExchange.isEmpty { Text("None") }
                    ForEach(snapshot.awaitingExchange) { grant in
                        HStack {
                            Text("Awaiting client: \(grant.clientName) (unverified) - \(grant.clientId)")
                            Spacer()
                            Button("Revoke") {
                                service.send(["id": UUID().uuidString, "type": "revoke-exchange",
                                              "authorizationId": grant.id])
                            }
                        }
                    }
                    ForEach(snapshot.grants) { grant in
                        VStack(alignment: .leading) {
                            HStack {
                                Text("Client: \(grant.clientName) (unverified) - \(grant.clientId)")
                                Spacer()
                                Button("Revoke") {
                                    service.send(["id": UUID().uuidString, "type": "revoke",
                                                  "grantId": grant.grantId])
                                }
                            }
                            Text(grant.permissions.sorted { $0.key < $1.key }
                                .map { "\($0.key): \($0.value)" }.joined(separator: ", "))
                            Text("Expires \(Date(timeIntervalSince1970: grant.expiresAt / 1000).formatted())")
                        }
                    }
                }
            }
            .padding()
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .frame(minWidth: 700, minHeight: 500)
        .sheet(item: $selected) { request in
            if let ceiling = service.snapshot?.ceiling {
                ApprovalView(service: service, request: request, ceiling: ceiling)
            }
        }
        .sheet(item: $selectedWrite) { request in
            WriteConfirmationView(service: service, request: request)
        }
    }
}

@main
struct LocalApp: App {
    @StateObject private var service = Service()

    var body: some Scene {
        WindowGroup {
            ContentView(service: service)
                .onAppear { service.start() }
        }
        .commands {
            CommandGroup(replacing: .appTermination) {
                Button("Quit MCPmacosApps") {
                    service.stop()
                    NSApplication.shared.terminate(nil)
                }
                .keyboardShortcut("q")
            }
        }
    }
}
