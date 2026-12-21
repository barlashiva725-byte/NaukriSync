# Security Specification — SarkariPath Firestore Rules

## 1. Data Invariants
1. **Strict Owner Isolation (PII Protection)**: `/users/{userId}` holds personal details (`email`, `phone`, `dateOfBirth`, `category`, `isPwBD`). Only `request.auth.uid == userId` may `get`, `create`, `update`, or `delete` their profile. Listing `/users` is strictly forbidden.
2. **Master Gate on Subcollections**: `/users/{userId}/trackedJobs/{jobId}` and `/users/{userId}/notificationStates/{notifId}` require the parent `/users/{userId}` document to exist and strictly enforce `ownerId == request.auth.uid == userId`.
3. **Immutable Ownership & Timestamps**: `ownerId` and `createdAt` cannot change after creation. `createdAt` (on create) and `updatedAt` (on create and update) must equal `request.time`.
4. **No Shadow Fields**: Every `create` validates exact required and allowed keys (`hasAll` + `hasOnly`). Every `update` validates `affectedKeys().hasOnly(...)` inside the action branch and wraps with `isValid[Entity](incoming())`.
5. **Path Variable Hardening**: Every single-document operation (`get`, `create`, `update`, `delete`) enforces `isValidId()` (`^[a-zA-Z0-9_\-]+$`, max 128 chars).
6. **Public Job Catalog Integrity**: `/jobs/{jobId}` allows `get` and `list` only for signed-in users where `resource.data.isPublished == true`. All client writes are denied so only a future backend scheduler can publish/update notifications.

## 2. The "Dirty Dozen" Attack Payloads
1. **Cross-User Profile Read**: User B attempts `get /users/userA` -> DENIED.
2. **Profile List Scraping**: User B attempts `list /users` -> DENIED.
3. **Identity Spoofing on Create**: User A attempts `create /users/userA` with `ownerId: "userB"` -> DENIED.
4. **Shadow Field Injection**: User A attempts `create /users/userA` with extra field `isAdmin: true` -> DENIED.
5. **Timestamp Spoofing**: User A attempts `create /users/userA` with client-provided `createdAt` in the past -> DENIED.
6. **Invalid Category Enum**: User A attempts `update /users/userA` with `category: "VIP"` -> DENIED.
7. **Out-of-Bounds Percentage**: User A attempts `update /users/userA` with `percentage: 140` -> DENIED.
8. **Unbounded Array Poisoning**: User A attempts `update /users/userA` with 20 items in `preferredSectors` -> DENIED.
9. **ID Poisoning**: User A attempts `create /users/userA/trackedJobs/../../bad$id` -> DENIED.
10. **Notes Value Poisoning**: User A attempts `update /users/userA/trackedJobs/ssc-cgl-2027` with a 5,000-character `notes` string -> DENIED.
11. **Orphaned Subcollection Write**: User A attempts `create /users/userA/trackedJobs/ssc-cgl-2027` before `/users/userA` exists -> DENIED.
12. **Client Tampering with Job Catalog**: User A attempts `create /jobs/fake-job-2027` -> DENIED.
