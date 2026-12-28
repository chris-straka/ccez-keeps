package dev.cstraka.keeps.sync

import android.content.Context
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.workDataOf
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import kotlinx.coroutines.CancellationException

/**
 * Local writes wait for connectivity. Keep a foreground refresh separate
 * so an edit cannot cancel the pull, or a refresh discard an offline edit.
 */
class SyncWorker(appContext: Context, params: WorkerParameters) : CoroutineWorker(appContext, params) {
    override suspend fun doWork(): Result {
        val app = applicationContext as dev.cstraka.keeps.KeepsApp
        if (!app.authStore.isEnrolled) return Result.success()
        return try {
            when (app.syncEngine.flush(pullChanges = inputData.getBoolean(PULL, false))) {
                SyncStatus.Idle -> Result.success()
                SyncStatus.NeedsLogin -> Result.failure()
                else -> retryOrFail()
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            retryOrFail()
        }
    }

    private fun retryOrFail() = if (runAttemptCount >= 3) Result.failure() else Result.retry()

    companion object {
        private const val NOW = "sync-now"
        private const val OPEN = "sync-open"
        private const val PULL = "pull-changes"

        private fun connected() = Constraints.Builder()
            .setRequiredNetworkType(NetworkType.CONNECTED)
            .build()

        fun scheduleNow(context: Context) {
            val req = OneTimeWorkRequestBuilder<SyncWorker>()
                .setConstraints(connected())
                .build()
            WorkManager.getInstance(context).enqueueUniqueWork(NOW, ExistingWorkPolicy.REPLACE, req)
        }

        fun refresh(context: Context) {
            val req = OneTimeWorkRequestBuilder<SyncWorker>()
                .setConstraints(connected())
                .setInputData(workDataOf(PULL to true))
                .build()
            WorkManager.getInstance(context).enqueueUniqueWork(OPEN, ExistingWorkPolicy.KEEP, req)
        }

        fun cancelLegacyPolling(context: Context) {
            WorkManager.getInstance(context).cancelUniqueWork("sync-periodic")
        }
    }
}
