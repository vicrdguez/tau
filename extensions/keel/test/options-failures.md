# Keel option failure cases

- Saving a configuration with too few architecture seats, a missing required judge, or identical base and trunk returns `bad_options` with the field path and message, not an unknown outcome. A rejected patch leaves the saved value unchanged.
- Reading a stored invalid configuration reports the same cross-field errors, with defaults considered.
- Valid worker and verifier models on the same provider can be saved and read.
