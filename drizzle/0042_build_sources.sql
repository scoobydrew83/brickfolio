CREATE TABLE `build_sources` (
	`moc_no` text NOT NULL,
	`set_no` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `build_sources_key` ON `build_sources` (`moc_no`,`set_no`);--> statement-breakpoint
CREATE INDEX `build_sources_set` ON `build_sources` (`set_no`);--> statement-breakpoint
INSERT OR IGNORE INTO `build_sources` (`moc_no`, `set_no`) SELECT `moc_no`, `source_set_no` FROM `builds` WHERE `source_set_no` <> '';