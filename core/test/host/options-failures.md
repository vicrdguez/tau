# Host option failure cases

- A whole-value option check sees schema defaults and the merged patch, after clearing keys set to null. Its field errors appear in reads and rejected patches with the same paths and messages.
- Cross-field rejection is `bad_options`, not a storage failure, and leaves the stored value unchanged. Required schema errors can still be omitted on a partial save while whole-value errors are reported.
