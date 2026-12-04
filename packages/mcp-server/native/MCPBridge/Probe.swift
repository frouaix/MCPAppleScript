import Contacts
import EventKit
import Foundation
import Photos

func executePermissionProbe(_ operation: String) async throws -> [String: String] {
    let access: String
    switch operation {
    case "probe.calendar":
        let store = EKEventStore()
        let granted: Bool
        if #available(macOS 14.0, *) {
            granted = try await store.requestFullAccessToEvents()
        } else {
            granted = try await withCheckedThrowingContinuation { continuation in
                store.requestAccess(to: .event) { granted, error in
                    if let error = error { continuation.resume(throwing: error) }
                    else { continuation.resume(returning: granted) }
                }
            }
        }
        access = granted ? "granted" : "denied"
    case "probe.reminders":
        let store = EKEventStore()
        let granted: Bool
        if #available(macOS 14.0, *) {
            granted = try await store.requestFullAccessToReminders()
        } else {
            granted = try await withCheckedThrowingContinuation { continuation in
                store.requestAccess(to: .reminder) { granted, error in
                    if let error = error { continuation.resume(throwing: error) }
                    else { continuation.resume(returning: granted) }
                }
            }
        }
        access = granted ? "granted" : "denied"
    case "probe.contacts":
        let store = CNContactStore()
        let granted: Bool = try await withCheckedThrowingContinuation { continuation in
            store.requestAccess(for: .contacts) { granted, error in
                if let error = error { continuation.resume(throwing: error) }
                else { continuation.resume(returning: granted) }
            }
        }
        access = granted ? "granted" : "denied"
    case "probe.photos":
        let status = await withCheckedContinuation { continuation in
            PHPhotoLibrary.requestAuthorization(for: .readWrite) { continuation.resume(returning: $0) }
        }
        switch status {
        case .authorized: access = "granted"
        case .limited: access = "limited"
        default: access = "denied"
        }
    default:
        try fail("Unsupported permission probe.")
    }
    return ["operation": operation, "access": access]
}
