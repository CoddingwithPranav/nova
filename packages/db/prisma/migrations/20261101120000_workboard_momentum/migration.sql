
-- CreateTable
CREATE TABLE "wb_workspace" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "icon" TEXT NOT NULL DEFAULT 'folder',
    "color" TEXT NOT NULL DEFAULT 'signal',
    "position" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "archivedAt" TIMESTAMP(3),

    CONSTRAINT "wb_workspace_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "wb_project" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "color" TEXT NOT NULL DEFAULT 'signal',
    "icon" TEXT NOT NULL DEFAULT 'folder-kanban',
    "nextNumber" INTEGER NOT NULL DEFAULT 1,
    "position" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "leadId" TEXT,
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "archivedAt" TIMESTAMP(3),

    CONSTRAINT "wb_project_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "wb_project_member" (
    "id" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "role" TEXT NOT NULL DEFAULT 'member',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "wb_project_member_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "wb_status" (
    "id" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "color" TEXT NOT NULL,
    "category" TEXT NOT NULL,
    "position" DOUBLE PRECISION NOT NULL,

    CONSTRAINT "wb_status_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "wb_label" (
    "id" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "color" TEXT NOT NULL,

    CONSTRAINT "wb_label_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "wb_milestone" (
    "id" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "startDate" TIMESTAMP(3),
    "dueDate" TIMESTAMP(3),
    "doneAt" TIMESTAMP(3),
    "celebratedAt" TIMESTAMP(3),
    "position" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "wb_milestone_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "wb_card" (
    "id" TEXT NOT NULL,
    "projectId" TEXT,
    "number" INTEGER,
    "type" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT NOT NULL DEFAULT '',
    "statusId" TEXT,
    "position" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "priority" TEXT NOT NULL DEFAULT 'none',
    "severity" TEXT,
    "startDate" TIMESTAMP(3),
    "dueDate" TIMESTAMP(3),
    "estimateMinutes" INTEGER,
    "assigneeId" TEXT,
    "reporterId" TEXT NOT NULL,
    "milestoneId" TEXT,
    "fields" JSONB NOT NULL DEFAULT '{}',
    "completedAt" TIMESTAMP(3),
    "archivedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "wb_card_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "wb_checklist_item" (
    "id" TEXT NOT NULL,
    "cardId" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "done" BOOLEAN NOT NULL DEFAULT false,
    "position" DOUBLE PRECISION NOT NULL DEFAULT 0,

    CONSTRAINT "wb_checklist_item_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "wb_comment" (
    "id" TEXT NOT NULL,
    "cardId" TEXT NOT NULL,
    "authorId" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "wb_comment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "wb_attachment" (
    "id" TEXT NOT NULL,
    "cardId" TEXT NOT NULL,
    "artifactId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "mimeType" TEXT NOT NULL,
    "sizeBytes" INTEGER NOT NULL DEFAULT 0,
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "wb_attachment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "wb_relation" (
    "id" TEXT NOT NULL,
    "fromId" TEXT NOT NULL,
    "toId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "wb_relation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "wb_activity" (
    "id" TEXT NOT NULL,
    "projectId" TEXT,
    "cardId" TEXT,
    "actorId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "data" JSONB NOT NULL DEFAULT '{}',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "wb_activity_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "wb_time_entry" (
    "id" TEXT NOT NULL,
    "cardId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "minutes" INTEGER NOT NULL,
    "note" TEXT,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "wb_time_entry_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "wb_template" (
    "id" TEXT NOT NULL,
    "projectId" TEXT,
    "type" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "title" TEXT NOT NULL DEFAULT '',
    "description" TEXT NOT NULL DEFAULT '',
    "fields" JSONB NOT NULL DEFAULT '{}',
    "checklist" TEXT[],
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "wb_template_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "wb_favorite" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "refId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "wb_favorite_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "wb_recent_view" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "cardId" TEXT NOT NULL,
    "viewedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "wb_recent_view_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "wb_focus" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "cardId" TEXT NOT NULL,
    "date" TEXT NOT NULL,
    "position" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "wb_focus_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "wb_saved_view" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "projectId" TEXT,
    "name" TEXT NOT NULL,
    "view" TEXT NOT NULL,
    "filters" JSONB NOT NULL DEFAULT '{}',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "wb_saved_view_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "wb_notification" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "actorId" TEXT NOT NULL,
    "cardId" TEXT,
    "kind" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "readAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "wb_notification_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "mo_profile" (
    "userId" TEXT NOT NULL,
    "identity" TEXT NOT NULL DEFAULT '',
    "focusAreas" TEXT[],
    "ambition" TEXT NOT NULL DEFAULT '',
    "freeTime" TEXT[],
    "joys" TEXT[],
    "reminderStyle" TEXT NOT NULL DEFAULT 'gentle',
    "yearlyMission" TEXT NOT NULL DEFAULT '',
    "missionDeadline" TIMESTAMP(3),
    "avatar" JSONB NOT NULL DEFAULT '{}',
    "companion" JSONB NOT NULL DEFAULT '{}',
    "preferences" JSONB NOT NULL DEFAULT '{}',
    "onboardedAt" TIMESTAMP(3),
    "adaptAskedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "mo_profile_pkey" PRIMARY KEY ("userId")
);

-- CreateTable
CREATE TABLE "mo_commitment" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "region" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "icon" TEXT NOT NULL,
    "easy" TEXT NOT NULL,
    "normal" TEXT NOT NULL,
    "challenge" TEXT NOT NULL,
    "easyMinutes" INTEGER NOT NULL,
    "normalMinutes" INTEGER NOT NULL,
    "challengeMinutes" INTEGER NOT NULL,
    "days" INTEGER[],
    "slot" TEXT NOT NULL DEFAULT 'side',
    "active" BOOLEAN NOT NULL DEFAULT true,
    "position" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "mo_commitment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "mo_day" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "date" TEXT NOT NULL,
    "isRest" BOOLEAN NOT NULL DEFAULT false,
    "mattersMost" TEXT,
    "proudOf" TEXT,
    "journal" TEXT,
    "mood" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "mo_day_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "mo_quest" (
    "id" TEXT NOT NULL,
    "dayId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "commitmentId" TEXT,
    "slot" TEXT NOT NULL,
    "region" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "icon" TEXT NOT NULL,
    "options" JSONB NOT NULL,
    "level" TEXT,
    "state" TEXT NOT NULL DEFAULT 'OPEN',
    "xp" INTEGER NOT NULL DEFAULT 0,
    "completedAt" TIMESTAMP(3),
    "position" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "mo_quest_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "mo_xp_event" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "region" TEXT NOT NULL,
    "amount" INTEGER NOT NULL,
    "source" TEXT NOT NULL,
    "refId" TEXT,
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "mo_xp_event_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "mo_achievement" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "unlockedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "mo_achievement_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "mo_unlock" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "item" TEXT NOT NULL,
    "unlockedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "mo_unlock_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "mo_meditation" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "minutes" INTEGER NOT NULL,
    "completedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "mo_meditation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "mo_pause_log" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "feelings" TEXT[],
    "action" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "mo_pause_log_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "mo_focus_shield" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "start" TEXT NOT NULL,
    "end" TEXT NOT NULL,
    "days" INTEGER[],
    "steps" TEXT[],
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "mo_focus_shield_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "mo_challenge_done" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "date" TEXT NOT NULL,
    "answer" TEXT,
    "correct" BOOLEAN,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "mo_challenge_done_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "mo_skill_node" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "tree" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "parentKey" TEXT,
    "name" TEXT NOT NULL,
    "description" TEXT NOT NULL DEFAULT '',
    "status" TEXT NOT NULL DEFAULT 'locked',
    "level" INTEGER NOT NULL DEFAULT 0,
    "practice" INTEGER NOT NULL DEFAULT 0,
    "notes" TEXT NOT NULL DEFAULT '',
    "project" TEXT NOT NULL DEFAULT '',
    "revisionDueAt" TIMESTAMP(3),
    "position" DOUBLE PRECISION NOT NULL DEFAULT 0,

    CONSTRAINT "mo_skill_node_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "mo_card" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "deck" TEXT NOT NULL,
    "front" TEXT NOT NULL,
    "back" TEXT NOT NULL,
    "example" TEXT,
    "ease" DOUBLE PRECISION NOT NULL DEFAULT 2.5,
    "interval" INTEGER NOT NULL DEFAULT 0,
    "reps" INTEGER NOT NULL DEFAULT 0,
    "dueAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastReviewedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "mo_card_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "mo_speaking" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "prompt" TEXT NOT NULL,
    "minutes" INTEGER NOT NULL DEFAULT 0,
    "transcript" TEXT NOT NULL DEFAULT '',
    "confidence" INTEGER,
    "feedback" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "mo_speaking_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "mo_memory" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "date" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "note" TEXT NOT NULL DEFAULT '',
    "category" TEXT NOT NULL DEFAULT 'moment',
    "people" TEXT NOT NULL DEFAULT '',
    "place" TEXT NOT NULL DEFAULT '',
    "artifactId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "mo_memory_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "mo_mission" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "milestoneKey" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT NOT NULL DEFAULT '',
    "doneAt" TIMESTAMP(3),
    "position" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "mo_mission_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "mo_job_application" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "company" TEXT NOT NULL,
    "role" TEXT NOT NULL,
    "url" TEXT,
    "location" TEXT NOT NULL DEFAULT 'Remote',
    "salary" TEXT,
    "source" TEXT,
    "status" TEXT NOT NULL DEFAULT 'RESEARCHING',
    "quality" INTEGER,
    "appliedAt" TIMESTAMP(3),
    "followUpAt" TIMESTAMP(3),
    "notes" TEXT NOT NULL DEFAULT '',
    "interviews" JSONB NOT NULL DEFAULT '[]',
    "improvements" TEXT[],
    "position" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "mo_job_application_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "mo_boss_battle" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "month" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT NOT NULL DEFAULT '',
    "doneAt" TIMESTAMP(3),
    "reflection" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "mo_boss_battle_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "mo_month" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "month" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "intention" TEXT NOT NULL DEFAULT '',
    "theme" TEXT NOT NULL DEFAULT 'dawn',
    "bannerArtifactId" TEXT,
    "bannerJobId" TEXT,
    "reflection" TEXT,
    "celebratedAt" TIMESTAMP(3),

    CONSTRAINT "mo_month_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "mo_guide_message" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "thread" TEXT NOT NULL DEFAULT 'chat',
    "role" TEXT NOT NULL,
    "content" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "mo_guide_message_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "_WbCardLabels" (
    "A" TEXT NOT NULL,
    "B" TEXT NOT NULL,

    CONSTRAINT "_WbCardLabels_AB_pkey" PRIMARY KEY ("A","B")
);

-- CreateIndex
CREATE INDEX "wb_workspace_position_idx" ON "wb_workspace"("position");

-- CreateIndex
CREATE UNIQUE INDEX "wb_project_key_key" ON "wb_project"("key");

-- CreateIndex
CREATE INDEX "wb_project_workspaceId_position_idx" ON "wb_project"("workspaceId", "position");

-- CreateIndex
CREATE UNIQUE INDEX "wb_project_member_projectId_userId_key" ON "wb_project_member"("projectId", "userId");

-- CreateIndex
CREATE INDEX "wb_status_projectId_position_idx" ON "wb_status"("projectId", "position");

-- CreateIndex
CREATE UNIQUE INDEX "wb_label_projectId_name_key" ON "wb_label"("projectId", "name");

-- CreateIndex
CREATE INDEX "wb_milestone_projectId_dueDate_idx" ON "wb_milestone"("projectId", "dueDate");

-- CreateIndex
CREATE INDEX "wb_card_projectId_statusId_position_idx" ON "wb_card"("projectId", "statusId", "position");

-- CreateIndex
CREATE INDEX "wb_card_assigneeId_idx" ON "wb_card"("assigneeId");

-- CreateIndex
CREATE INDEX "wb_card_dueDate_idx" ON "wb_card"("dueDate");

-- CreateIndex
CREATE INDEX "wb_card_archivedAt_idx" ON "wb_card"("archivedAt");

-- CreateIndex
CREATE INDEX "wb_card_createdAt_idx" ON "wb_card"("createdAt" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "wb_card_projectId_number_key" ON "wb_card"("projectId", "number");

-- CreateIndex
CREATE INDEX "wb_checklist_item_cardId_position_idx" ON "wb_checklist_item"("cardId", "position");

-- CreateIndex
CREATE INDEX "wb_comment_cardId_createdAt_idx" ON "wb_comment"("cardId", "createdAt");

-- CreateIndex
CREATE INDEX "wb_attachment_cardId_idx" ON "wb_attachment"("cardId");

-- CreateIndex
CREATE INDEX "wb_relation_toId_idx" ON "wb_relation"("toId");

-- CreateIndex
CREATE UNIQUE INDEX "wb_relation_fromId_toId_kind_key" ON "wb_relation"("fromId", "toId", "kind");

-- CreateIndex
CREATE INDEX "wb_activity_projectId_createdAt_idx" ON "wb_activity"("projectId", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "wb_activity_cardId_createdAt_idx" ON "wb_activity"("cardId", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "wb_activity_createdAt_idx" ON "wb_activity"("createdAt" DESC);

-- CreateIndex
CREATE INDEX "wb_time_entry_cardId_idx" ON "wb_time_entry"("cardId");

-- CreateIndex
CREATE INDEX "wb_time_entry_at_idx" ON "wb_time_entry"("at");

-- CreateIndex
CREATE INDEX "wb_template_projectId_idx" ON "wb_template"("projectId");

-- CreateIndex
CREATE UNIQUE INDEX "wb_favorite_userId_kind_refId_key" ON "wb_favorite"("userId", "kind", "refId");

-- CreateIndex
CREATE INDEX "wb_recent_view_userId_viewedAt_idx" ON "wb_recent_view"("userId", "viewedAt" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "wb_recent_view_userId_cardId_key" ON "wb_recent_view"("userId", "cardId");

-- CreateIndex
CREATE INDEX "wb_focus_userId_date_idx" ON "wb_focus"("userId", "date");

-- CreateIndex
CREATE UNIQUE INDEX "wb_focus_userId_cardId_date_key" ON "wb_focus"("userId", "cardId", "date");

-- CreateIndex
CREATE INDEX "wb_saved_view_userId_idx" ON "wb_saved_view"("userId");

-- CreateIndex
CREATE INDEX "wb_notification_userId_readAt_idx" ON "wb_notification"("userId", "readAt");

-- CreateIndex
CREATE INDEX "wb_notification_userId_createdAt_idx" ON "wb_notification"("userId", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "mo_commitment_userId_active_idx" ON "mo_commitment"("userId", "active");

-- CreateIndex
CREATE UNIQUE INDEX "mo_day_userId_date_key" ON "mo_day"("userId", "date");

-- CreateIndex
CREATE INDEX "mo_quest_userId_completedAt_idx" ON "mo_quest"("userId", "completedAt");

-- CreateIndex
CREATE INDEX "mo_quest_dayId_idx" ON "mo_quest"("dayId");

-- CreateIndex
CREATE INDEX "mo_xp_event_userId_createdAt_idx" ON "mo_xp_event"("userId", "createdAt");

-- CreateIndex
CREATE INDEX "mo_xp_event_userId_source_refId_idx" ON "mo_xp_event"("userId", "source", "refId");

-- CreateIndex
CREATE UNIQUE INDEX "mo_achievement_userId_key_key" ON "mo_achievement"("userId", "key");

-- CreateIndex
CREATE UNIQUE INDEX "mo_unlock_userId_item_key" ON "mo_unlock"("userId", "item");

-- CreateIndex
CREATE INDEX "mo_meditation_userId_completedAt_idx" ON "mo_meditation"("userId", "completedAt");

-- CreateIndex
CREATE INDEX "mo_pause_log_userId_createdAt_idx" ON "mo_pause_log"("userId", "createdAt");

-- CreateIndex
CREATE INDEX "mo_focus_shield_userId_idx" ON "mo_focus_shield"("userId");

-- CreateIndex
CREATE INDEX "mo_challenge_done_userId_date_idx" ON "mo_challenge_done"("userId", "date");

-- CreateIndex
CREATE UNIQUE INDEX "mo_challenge_done_userId_key_date_key" ON "mo_challenge_done"("userId", "key", "date");

-- CreateIndex
CREATE UNIQUE INDEX "mo_skill_node_userId_tree_key_key" ON "mo_skill_node"("userId", "tree", "key");

-- CreateIndex
CREATE INDEX "mo_card_userId_deck_dueAt_idx" ON "mo_card"("userId", "deck", "dueAt");

-- CreateIndex
CREATE INDEX "mo_speaking_userId_createdAt_idx" ON "mo_speaking"("userId", "createdAt");

-- CreateIndex
CREATE INDEX "mo_memory_userId_date_idx" ON "mo_memory"("userId", "date");

-- CreateIndex
CREATE INDEX "mo_mission_userId_milestoneKey_idx" ON "mo_mission"("userId", "milestoneKey");

-- CreateIndex
CREATE INDEX "mo_job_application_userId_status_idx" ON "mo_job_application"("userId", "status");

-- CreateIndex
CREATE INDEX "mo_boss_battle_userId_month_idx" ON "mo_boss_battle"("userId", "month");

-- CreateIndex
CREATE UNIQUE INDEX "mo_month_userId_month_key" ON "mo_month"("userId", "month");

-- CreateIndex
CREATE INDEX "mo_guide_message_userId_thread_createdAt_idx" ON "mo_guide_message"("userId", "thread", "createdAt");

-- CreateIndex
CREATE INDEX "_WbCardLabels_B_index" ON "_WbCardLabels"("B");

-- AddForeignKey
ALTER TABLE "wb_project" ADD CONSTRAINT "wb_project_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "wb_workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "wb_project_member" ADD CONSTRAINT "wb_project_member_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "wb_project"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "wb_status" ADD CONSTRAINT "wb_status_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "wb_project"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "wb_label" ADD CONSTRAINT "wb_label_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "wb_project"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "wb_milestone" ADD CONSTRAINT "wb_milestone_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "wb_project"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "wb_card" ADD CONSTRAINT "wb_card_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "wb_project"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "wb_card" ADD CONSTRAINT "wb_card_statusId_fkey" FOREIGN KEY ("statusId") REFERENCES "wb_status"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "wb_card" ADD CONSTRAINT "wb_card_milestoneId_fkey" FOREIGN KEY ("milestoneId") REFERENCES "wb_milestone"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "wb_checklist_item" ADD CONSTRAINT "wb_checklist_item_cardId_fkey" FOREIGN KEY ("cardId") REFERENCES "wb_card"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "wb_comment" ADD CONSTRAINT "wb_comment_cardId_fkey" FOREIGN KEY ("cardId") REFERENCES "wb_card"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "wb_attachment" ADD CONSTRAINT "wb_attachment_cardId_fkey" FOREIGN KEY ("cardId") REFERENCES "wb_card"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "wb_relation" ADD CONSTRAINT "wb_relation_fromId_fkey" FOREIGN KEY ("fromId") REFERENCES "wb_card"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "wb_relation" ADD CONSTRAINT "wb_relation_toId_fkey" FOREIGN KEY ("toId") REFERENCES "wb_card"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "wb_time_entry" ADD CONSTRAINT "wb_time_entry_cardId_fkey" FOREIGN KEY ("cardId") REFERENCES "wb_card"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "wb_template" ADD CONSTRAINT "wb_template_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "wb_project"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "mo_quest" ADD CONSTRAINT "mo_quest_dayId_fkey" FOREIGN KEY ("dayId") REFERENCES "mo_day"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "_WbCardLabels" ADD CONSTRAINT "_WbCardLabels_A_fkey" FOREIGN KEY ("A") REFERENCES "wb_card"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "_WbCardLabels" ADD CONSTRAINT "_WbCardLabels_B_fkey" FOREIGN KEY ("B") REFERENCES "wb_label"("id") ON DELETE CASCADE ON UPDATE CASCADE;

