-- Scan coverage: how much of what is installed a scan could check. Sent by a Mac's brew vulns
-- scan; null for Trivy and on a failed scan. One new nullable column, nothing existing changes.
-- See docs/vulnerability-scanning.md, "Macs".
ALTER TABLE "device_vulnerability_scans" ADD COLUMN "coverage" jsonb;