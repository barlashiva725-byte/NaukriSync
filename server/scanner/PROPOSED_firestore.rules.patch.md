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

## 3. Proposed Addition: Deduplication Hash Index (`/jobHashes/{contentHash}`)

Place at top level alongside `/scanRuns`:

```rules
// --- Collection: Scanner Deduplication Hashes (Server Admin SDK only) ---
match /jobHashes/{contentHash} {
  allow read, write: if false;
}
```

## 4. Schema Check Before Applying
- Update `firebase-blueprint.json` with `notifications`, `fcmTokens`, and `jobHashes`.
- Run `npx eslint firestore.rules` and test with the Firebase Local Emulator Suite before deploying.
- Existing rules for `/users/{userId}`, `/trackedJobs`, `/notificationStates`, `/admins`, `/jobs`, `/sources`, and `/scanRuns` remain untouched.
