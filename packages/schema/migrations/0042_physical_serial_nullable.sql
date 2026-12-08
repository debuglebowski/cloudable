-- Adding a Mac (Mac plan, section 4): a person adds the device before its agent has run, so
-- the serial is not known yet. The first posture report fills it. See docs/agents.md, "macOS".
ALTER TABLE "physical_devices" ALTER COLUMN "serial_number" DROP NOT NULL;