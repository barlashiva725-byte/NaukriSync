# Proposed `firestore.rules` Changes (FOR REVIEW ONLY — NOT APPLIED)

Per your instructions, **`/firestore.rules` was NOT modified**.  
Review the proposed additions below before approving any security-rules deployment.

## 1. Proposed Addition: Persisted Personalized Notifications (`/users/{userId}/notifications/{alertId}`)

Place inside the existing `match /users/{userId} { ... }` block alongside `trackedJobs` and `notificationStates`:

```rules
// --- Subcollection: Persisted Personalized Notifications (Admin SDK creates; owner reads/marks read) ---
match /notifications/{alertId} {
  allow get: if isValidId(userId) && isValidId(alertId) && isOwner(userId) && hasParentUser(userId);
  allow list: if isOwner(userId) && resource.data.userId == request.auth.uid;

  // Written exclusively by the trusted backend scanner (Admin SDK bypasses rules).
  allow create, delete: if false;

  // Owners may toggle ONLY read status and updatedAt on their own notifications.
  allow update: if isValidId(userId)
    && isValidId(alertId)
    && isOwner(userId)
    && incoming().userId == existing().userId
    && incoming().diff(existing()).affectedKeys().hasOnly(['read', 'updatedAt'])
    && incoming().read is bool
    && (incoming().updatedAt == request.time || incoming().updatedAt is timestamp)
    && hasParentUser(userId);
}
```

## 2. Proposed Addition: User Push Notification Tokens (`/users/{userId}/fcmTokens/{tokenId}`)

Place inside the existing `match /users/{userId} { ... }` block:

```rules
// --- Subcollection: Web Push (FCM) Tokens (owner manages own device tokens only) ---
match /fcmTokens/{tokenId} {
  allow get: if isValidId(userId) && isValidId(tokenId) && isOwner(userId) && hasParentUser(userId);
  allow list: if isOwner(userId) && resource.data.ownerId == request.auth.uid;

  allow create, update: if isValidId(userId)
    && isValidId(tokenId)
    && isOwner(userId)
    && incoming().keys().hasAll(['ownerId', 'token', 'platform', 'updatedAt'])
    && incoming().keys().hasOnly(['ownerId', 'token', 'platform', 'updatedAt'])
    && incoming().ownerId == userId
    && incoming().token is string && incoming().token.size() >= 20 && incoming().token.size() <= 4096
    && incoming().platform in ['web', 'android', 'ios']
    && (incoming().updatedAt == request.time || incoming().updatedAt is timestamp)
    && hasParentUser(userId);

  allow delete: if isValidId(userId) && isValidId(tokenId) && isOwner(userId) && hasParentUser(userId);
}
```

## 3. Proposed Addition: Server-Only Scanner Collections (Explicit Default-Deny)

Place at top level alongside `/scanRuns`:

```rules
// --- Server-managed scanner collections (Admin SDK only; client access denied) ---
match /jobHashes/{contentHash} {
  allow read, write: if false;
}
match /scanAmendments/{amendmentId} {
  allow read, write: if false;
}
match /scanOriginalSnapshots/{jobId} {
  allow read, write: if false;
}
match /scanDeferredUrls/{sourceId} {
  allow read, write: if false;
}
match /scanExecutionLocks/{lockId} {
  allow read, write: if false;
}
match /scanExecutions/{executionId} {
  allow read, write: if false;
}
match /sourceHealth/{sourceId} {
  allow read, write: if false;
}
match /notificationDeliveryLedger/{ledgerId} {
  allow read, write: if false;
}
```

## 4. Additional Review Item: `notificationPreferences` on `/users/{userId}`
- The current `isValidUserProfile()` helper in `/firestore.rules` uses `keys.hasOnly([...])` and does **not** include `notificationPreferences`.
- Before adding client-side notification preference editing, add a validated `notificationPreferences` map check to `isValidUserProfile()` and sync `firebase-blueprint.json`.
- Also consider tightening `officialUrl` / `officialPdfUrl` / `applicationUrl` in `isValidJobRecord()` to `^https://.+` once all legacy official links are confirmed HTTPS.

## 5. Schema & Index Check Before Applying
- Update `firebase-blueprint.json` with `notifications`, `fcmTokens`, `notificationDeliveryLedger`, `jobHashes`, and the Phase 4.14 scanner collections.
- Deploy composite indexes via `firebase deploy --only firestore:indexes` (includes `notificationDeliveryLedger`: `userId` ASC, `ledgerId` ASC).
- Run `npx eslint firestore.rules` and test with the Firebase Local Emulator Suite before deploying.
- Existing rules for `/users/{userId}`, `/trackedJobs`, `/notificationStates`, `/admins`, `/jobs`, `/sources`, and `/scanRuns` remain untouched.
