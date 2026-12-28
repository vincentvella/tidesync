// Made by tidesync-migrations. Don't edit.
export default {
  "journal": {
    "version": "7",
    "dialect": "sqlite",
    "entries": [
      {
        "idx": 0,
        "version": "6",
        "when": 1798493149356,
        "tag": "0000_lush_captain_britain",
        "breakpoints": true
      },
      {
        "idx": 1,
        "version": "6",
        "when": 1798494925302,
        "tag": "0001_mature_nightcrawler",
        "breakpoints": true
      }
    ]
  },
  "migrations": {
    "m0000": "CREATE TABLE `parts` (\n\t`id` text PRIMARY KEY NOT NULL,\n\t`name` text NOT NULL,\n\t`quantity` integer NOT NULL\n);\n--> statement-breakpoint\nCREATE UNIQUE INDEX `parts_name_unique` ON `parts` (`name`);",
    "m0001": "ALTER TABLE `parts` ADD `note` text;"
  }
};
