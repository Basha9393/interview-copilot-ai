# Firestore Setup Guide

## Overview

The application now uses Google Cloud Firestore for session management, providing:
- **Session persistence** across app restarts
- **Cloud backup** of all interview data
- **Session history** with analytics
- **Multi-device sync** (if configured)

## Setup Instructions

### Quick Setup (CLI - Recommended)

**Automated setup via command line:**

```bash
# Run the setup script
./setup-firebase.sh
```

This script will:
- Install Firebase CLI (if needed)
- Log you into Firebase
- Create or select a Firebase project
- Set up Firestore and Storage
- Generate and save config to `.env` file
- Deploy security rules

**Requirements:**
- Node.js and npm installed
- Firebase account (will prompt for login)

---

### Manual Setup (Web Console)

If you prefer to set up manually via the web console:

#### 1. Create Firebase Project

1. Go to [Firebase Console](https://console.firebase.google.com/)
2. Click "Add project" or select an existing project
3. Follow the setup wizard
4. Enable **Firestore Database** (Native mode)
5. Enable **Cloud Storage** (for images/attachments)

### 2. Get Firebase Configuration

1. In Firebase Console, go to **Project Settings** (gear icon)
2. Scroll down to "Your apps" section
3. Click the **Web** icon (`</>`) to add a web app
4. Register your app (name it "Interview Copilot AI")
5. Copy the Firebase configuration object

### 3. Configure Environment Variables

Create or update your `.env` file in the project root:

```bash
# Firebase Configuration
VITE_FIREBASE_API_KEY=your-api-key-here
VITE_FIREBASE_AUTH_DOMAIN=your-project.firebaseapp.com
VITE_FIREBASE_PROJECT_ID=your-project-id
VITE_FIREBASE_STORAGE_BUCKET=your-project.appspot.com
VITE_FIREBASE_MESSAGING_SENDER_ID=your-sender-id
VITE_FIREBASE_APP_ID=your-app-id
```

### 4. Set Firestore Security Rules

In Firebase Console → Firestore Database → Rules, use:

```javascript
rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    // Users can only access their own data
    match /users/{userId} {
      allow read, write: if true; // For single-user app
      
      // For multi-user with authentication, use:
      // allow read, write: if request.auth != null && request.auth.uid == userId;
      
      match /sessions/{sessionId} {
        allow read, write: if true;
        
        match /messages/{messageId} {
          allow read, write: if true;
        }
        
        match /usage_logs/{logId} {
          allow read, write: if true;
        }
        
        match /regenerated_answers/{answerId} {
          allow read, write: if true;
        }
      }
    }
  }
}
```

**Note:** The rules above allow all access for a single-user app. For production with authentication, implement proper security rules.

### 5. Set Cloud Storage Rules

In Firebase Console → Storage → Rules:

```javascript
rules_version = '2';
service firebase.storage {
  match /b/{bucket}/o {
    match /users/{userId}/sessions/{sessionId}/images/{imageId} {
      allow read, write: if true; // Adjust for your security needs
    }
  }
}
```

## Features Implemented

### ✅ Session Management
- **Auto-create session** when capturing starts
- **Timer** with pause/resume functionality
- **End session** button to finalize and save
- **Session status** tracking (active, paused, ended)

### ✅ Data Storage
- **Messages** saved to Firestore in real-time
- **Usage logs** tracked per session
- **Session metadata** (role, domain, duration, cost)
- **Pause events** tracked for accurate duration

### ✅ Dashboard
- **Current session** card with live stats
- **Session history** table with all past sessions
- **Analytics** (total sessions, cost, avg duration, most used role)
- **Session details** view (click to load messages)

### ✅ Local Fallback
- If Firestore is not configured, app works with local storage only
- Warning message shown in dashboard when Firestore unavailable
- All features work locally, but data won't sync to cloud

## Cost Estimation

### Firestore Free Tier (Daily)
- **50,000 reads/day** - Free
- **20,000 writes/day** - Free
- **1 GiB storage** - Free
- **10 GiB outbound/month** - Free

### Typical Usage
- **Light user** (10 sessions/month): **$0** (within free tier)
- **Moderate user** (50 sessions/month): **~$0.50/month**
- **Heavy user** (200+ sessions/month): **~$2-5/month**

### After Free Tier
- Reads: **$0.03 per 100,000**
- Writes: **$0.09 per 100,000**
- Storage: **$0.18 per GiB/month**

## Troubleshooting

### "Firestore not initialized" Warning
- Check that all environment variables are set in `.env`
- Restart the dev server after adding env variables
- Verify Firebase project is active

### "Failed to create session" Error
- Check Firebase project permissions
- Verify Firestore is enabled in Firebase Console
- Check browser console for detailed error messages

### Data Not Syncing
- Check internet connection
- Verify Firestore security rules allow writes
- Check browser console for errors

## Data Structure

### Sessions Collection
```
users/{userId}/sessions/{sessionId}
  - id: string
  - startTime: timestamp
  - endTime: timestamp | null
  - duration: number (ms)
  - status: 'active' | 'paused' | 'ended'
  - context: { role, domain, resumeSummary, jdSummary }
  - stats: { totalCost, messageCount, regenerationCount }
  - pauseEvents: Array<PauseEvent>
```

### Messages Subcollection
```
users/{userId}/sessions/{sessionId}/messages/{messageId}
  - id: string
  - role: 'interviewer' | 'copilot'
  - text: string
  - image: string (base64 or URL)
  - timestamp: timestamp
```

## Next Steps

1. **Set up Firebase** following the steps above
2. **Test session creation** by starting a capture session
3. **Verify data** in Firebase Console → Firestore
4. **Check dashboard** to see session history

## Support

If you encounter issues:
1. Check browser console for errors
2. Verify Firebase configuration
3. Check Firestore security rules
4. Ensure internet connection is active
