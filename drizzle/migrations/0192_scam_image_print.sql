-- A second, sturdier fingerprint for the shared scam image list. Older entries keep working without it.
ALTER TABLE `scam_image_hashes` ADD COLUMN `print` text;
