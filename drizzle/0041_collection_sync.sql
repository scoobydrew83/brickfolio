CREATE TABLE `sync_links` (
	`service` text NOT NULL,
	`list` text NOT NULL,
	`set_no` text NOT NULL,
	`qty` integer NOT NULL,
	`unknown` integer DEFAULT false NOT NULL,
	`synced_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `sync_links_key` ON `sync_links` (`service`,`list`,`set_no`);