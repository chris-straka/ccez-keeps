package dev.cstraka.keeps.data

import androidx.room.Dao
import androidx.room.Database
import androidx.room.Insert
import androidx.room.OnConflictStrategy
import androidx.room.Query
import androidx.room.RoomDatabase
import androidx.room.Entity
import androidx.room.PrimaryKey
import androidx.room.Transaction
import androidx.room.migration.Migration
import androidx.sqlite.db.SupportSQLiteDatabase
import dev.cstraka.keeps.sync.Attachment
import dev.cstraka.keeps.sync.ChecklistItem
import dev.cstraka.keeps.sync.Note
import dev.cstraka.keeps.sync.PendingNoteDelete
import dev.cstraka.keeps.sync.apiJson
import kotlinx.coroutines.flow.Flow
import kotlinx.serialization.decodeFromString
import kotlinx.serialization.encodeToString

/**
 * Room mirror of the frozen Note contract. Column names match the D1 table
 * (id, title, body, color, pinned, archived, updatedAt, deleted); booleans
 * are stored as 0/1 exactly like the server mapping in worker/notes.ts.
 */
@Entity(tableName = "notes")
data class NoteEntity(
    @PrimaryKey val id: String,
    val title: String = "",
    val body: String = "",
    val color: String = "default",
    val pinned: Int = 0,
    val archived: Int = 0,
    val updatedAt: Long = 0L,
    val deleted: Int = 0,
    /** Manual sort position, ascending; 0 = legacy cluster (v6). */
    val sortOrder: Double = 0.0,
    /** Label ids as a JSON array string (v3; dangling ids are inert). */
    val labelIds: String = "[]",
    /** Reminder fire time, unix epoch ms; null = none (v3). */
    val reminderAt: Long? = null,
    /** Repeat rule ("daily"/"weekly"); null = fires once (v4). */
    val repeat: String? = null,
    /** Checklist items as a JSON array string; null = plain text note (v5). */
    val checklist: String? = null,
    /** Image attachments as a JSON array string (v5). */
    val attachments: String = "[]",
)

fun NoteEntity.toNote(): Note = Note(
    id = id, title = title, body = body, color = color,
    pinned = pinned == 1, archived = archived == 1,
    updatedAt = updatedAt, deleted = deleted == 1,
    order = sortOrder,
    labelIds = try {
        apiJson.decodeFromString<List<String>>(labelIds)
    } catch (e: Exception) {
        emptyList()
    },
    reminderAt = reminderAt,
    repeat = repeat,
    checklist = decodeChecklist(checklist),
    attachments = decodeAttachments(attachments),
)

fun Note.toEntity(): NoteEntity = NoteEntity(
    id = id, title = title, body = body, color = color,
    pinned = if (pinned) 1 else 0, archived = if (archived) 1 else 0,
    updatedAt = updatedAt, deleted = if (deleted) 1 else 0,
    sortOrder = order,
    labelIds = apiJson.encodeToString(labelIds),
    reminderAt = reminderAt,
    repeat = repeat,
    checklist = checklist?.let { apiJson.encodeToString(it) },
    attachments = apiJson.encodeToString(attachments),
)

private fun decodeChecklist(raw: String?): List<ChecklistItem>? {
    if (raw == null) return null
    return try {
        apiJson.decodeFromString<List<ChecklistItem>>(raw)
    } catch (e: Exception) {
        null
    }
}

private fun decodeAttachments(raw: String): List<Attachment> {
    return try {
        apiJson.decodeFromString<List<Attachment>>(raw)
    } catch (e: Exception) {
        emptyList()
    }
}

@Dao
interface NoteDao {
    @Query("SELECT * FROM notes ORDER BY pinned DESC, sortOrder ASC, updatedAt DESC")
    fun observeAll(): Flow<List<NoteEntity>>

    @Query("SELECT MIN(sortOrder) FROM notes")
    suspend fun minSortOrder(): Double?

    @Query("SELECT * FROM notes")
    suspend fun all(): List<NoteEntity>

    @Query("SELECT * FROM notes WHERE id = :id")
    suspend fun byId(id: String): NoteEntity?

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsertAll(rows: List<NoteEntity>)

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsert(row: NoteEntity)

    @Query("DELETE FROM notes WHERE id = :id")
    suspend fun dropLocal(id: String)

    @Transaction
    suspend fun tombstone(id: String): Note? {
        val current = byId(id) ?: return null
        val row = current.copy(deleted = 1, updatedAt = System.currentTimeMillis())
        upsert(row)
        return row.toNote()
    }

    @Transaction
    suspend fun finishDelete(pending: PendingNoteDelete) {
        if (pending.shouldDrop(byId(pending.id)?.toNote())) dropLocal(pending.id)
    }
}

@Database(
    entities = [NoteEntity::class, DrawingEntity::class, LabelEntity::class],
    version = 6,
    exportSchema = false,
)
abstract class KeepsDatabase : RoomDatabase() {
    abstract fun noteDao(): NoteDao
    abstract fun drawingDao(): DrawingDao
    abstract fun labelDao(): LabelDao
}

/**
 * v4 -> v5: note checklist + attachments columns. Existing rows keep their
 * rows; new columns default to plain text note with no attachments.
 */
val MIGRATION_4_5 = object : Migration(4, 5) {
    override fun migrate(db: SupportSQLiteDatabase) {
        db.execSQL("ALTER TABLE `notes` ADD COLUMN `checklist` TEXT")
        db.execSQL("ALTER TABLE `notes` ADD COLUMN `attachments` TEXT NOT NULL DEFAULT '[]'")
    }
}

/**
 * v5 -> v6: note sortOrder column (manual reorder). Existing rows default
 * to 0, the legacy cluster, preserving recency order among themselves.
 */
val MIGRATION_5_6 = object : Migration(5, 6) {
    override fun migrate(db: SupportSQLiteDatabase) {
        db.execSQL("ALTER TABLE `notes` ADD COLUMN `sortOrder` REAL NOT NULL DEFAULT 0.0")
    }
}
