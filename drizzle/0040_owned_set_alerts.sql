ALTER TABLE `sets` ADD `sell_target` real;--> statement-breakpoint
ALTER TABLE `sets` ADD `value_alert_pct` real;--> statement-breakpoint
ALTER TABLE `sets` ADD `alerts_muted` integer;--> statement-breakpoint
ALTER TABLE `sets` ADD `value_alert_base` real;--> statement-breakpoint
ALTER TABLE `sets` ADD `value_alert_currency` text;--> statement-breakpoint
ALTER TABLE `sets` ADD `value_alert_at` text;--> statement-breakpoint
ALTER TABLE `sets` ADD `sell_alerted_at` text;--> statement-breakpoint
ALTER TABLE `sets` ADD `retire_alerted_at` text;