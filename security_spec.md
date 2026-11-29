# ProTimer Global Live Links — Firestore Security Specification

## 1. Data Invariants
1. **Strict Ownership**: Every `LiveRoom` (`/liveRooms/{roomId}`) has an immutable `ownerId` matching `request.auth.uid` of a verified Google account (`request.auth.token.email_verified == true`).
2. **Master Gate on Subcollection**: Every `LiveCue` (`/liveRooms/{roomId}/cues/{cueId}`) cannot be created, updated, or deleted unless its parent `/liveRooms/{roomId}` exists AND the parent's `ownerId == request.auth.uid`.
3. **No Global Scraping**: Unauthenticated viewers can NEVER list `/liveRooms`. Only the verified owner can query their own rooms (`resource.data.ownerId == request.auth.uid`).
4. **Live-Only Remote Viewing**: Remote viewers who possess the unguessable `roomId` URL may `get` `/liveRooms/{roomId}` ONLY when `resource.data.isLive == true`, and may read `/liveRooms/{roomId}/cues` ONLY where `resource.data.isPublicViewable == true`. Stopping the broadcast revokes remote read access immediately.
5. **No PII Exposure**: Neither `LiveRoom` nor `LiveCue` stores operator emails, phone numbers, addresses, or private account data.
6. **Temporal & Structural Integrity**: `createdAt` and `updatedAt` MUST equal `request.time` on create; `updatedAt` MUST equal `request.time` on update; `roomId`, `ownerId`, and `createdAt` are immutable after creation; all strings enforce strict `.size()` bounds; all keys enforce `hasAll` + `hasOnly` and action-scoped `affectedKeys().hasOnly(...)`.

## 2. The "Dirty Dozen" Adversarial Payloads
1. **Unauthenticated Room Create**: Attempt to create `/liveRooms/pt_abc12345` with `auth == null` -> `PERMISSION_DENIED`.
2. **Unverified Email Create**: Attempt to create `/liveRooms/pt_abc12345` with `email_verified: false` -> `PERMISSION_DENIED`.
3. **Identity Spoofing (`ownerId` mismatch)**: Authenticated user `uid_a` tries to create a room with `ownerId: "uid_b"` -> `PERMISSION_DENIED`.
4. **Shadow / Ghost Field Injection**: Owner tries to create or update a room with extra key `isAdmin: true` -> `PERMISSION_DENIED`.
5. **ID Poisoning**: Attempt to create `/liveRooms/bad$id/..` or an ID > 64 chars -> `PERMISSION_DENIED`.
6. **Resource / String Exhaustion**: Owner tries to set `messageText` to a 10KB string (> 400 chars) -> `PERMISSION_DENIED`.
7. **Immutable Field Tampering**: Owner tries to modify `ownerId` or `createdAt` during an update -> `PERMISSION_DENIED`.
8. **Client-Forged Timestamp**: Owner sends a backdated `updatedAt` instead of `serverTimestamp()` (`request.time`) -> `PERMISSION_DENIED`.
9. **Unauthorized Room List Scraping**: Unauthenticated user or non-owner tries to list `/liveRooms` without matching `ownerId` -> `PERMISSION_DENIED`.
10. **Paused Room Unauthorized Read**: Unauthenticated viewer tries to `get` `/liveRooms/{roomId}` when `isLive == false` -> `PERMISSION_DENIED`.
11. **Orphaned / Hijacked Cue Write**: User `uid_b` tries to create or overwrite `/liveRooms/{roomA}/cues/cue_1` owned by `uid_a` -> `PERMISSION_DENIED`.
12. **Value Poisoning on Update**: Owner attempts to update `speed` to `9999` (outside `1..200`) or `status` to `"hacked"` -> `PERMISSION_DENIED`.
