# Writes random .rds and .rda files, of what R's vectors, lists and attributes can
# hold, for scripts/compare.mjs:
#   Rscript scripts/random.R folder count seed
args <- commandArgs(trailingOnly = TRUE)
set.seed(as.integer(args[3]))
one <- function(x) x[[sample.int(length(x), 1)]]
maybe <- function(p = 0.5) runif(1) < p
len <- function() one(c(0L, 1L, 1L, 2L, 3L, 5L, 9L, 40L, 300L))
word <- function() one(c("a", "", "NA", "x.y", "caf\u00e9", "\u65e5\u672c", "tab\there", "line\nend", "back\\slash", "\"q\"", "\U1F600", strrep("long", 90)))
strings <- function(n) {
  x <- vapply(seq_len(n), function(i) word(), "")
  x[runif(n) < 0.15] <- NA
  if (maybe(0.2)) x <- iconv(x, "UTF-8", "latin1", sub = "?")
  x
}
atomic <- function(n = len()) switch(sample.int(12, 1),
  sample(c(TRUE, FALSE, NA), n, TRUE),
  sample(c(NA, -5:5, .Machine$integer.max), n, TRUE),
  sample(c(NA, NaN, Inf, -Inf, 0, -0, 1.5, 1e300, 5e-324, pi), n, TRUE),
  rnorm(n) * 10^sample(-20:20, 1),
  strings(n),
  complex(real = rnorm(n), imaginary = sample(c(0, NA, 2), n, TRUE)),
  as.raw(sample(0:255, n, TRUE)),
  seq_len(n) + one(c(0L, 3L, -7L)),
  as.numeric(seq_len(n)),
  as.character(seq_len(n) + one(c(0, 1e5))),
  rev(seq_len(n)),
  as.character(sample(c(NA, 1e5, 0.1, 1e-7, 123456.7), n, TRUE)))
dressed <- function(x) {
  n <- length(x)
  switch(sample.int(9, 1),
    x,
    structure(x, names = strings(n)),
    if (n) matrix(x, ncol = n, dimnames = if (maybe()) list("r", strings(n))) else x,
    factor(sample(letters[1:3], n, TRUE), ordered = maybe()),
    as.Date("2024-01-01") + seq_len(n),
    as.POSIXct(runif(n) * 1e9, tz = one(c("", "UTC", "Asia/Tokyo"))),
    as.difftime(runif(n), units = "mins"),
    structure(x, label = word(), class = one(c("odd", "haven_labelled")), labels = c(yes = 1)),
    if (n > 3) array(x, c(1, 1, n)) else x)
}
other <- function() switch(sample.int(12, 1), NULL, quote(f(x, y = 2)), y ~ x + z, function(a, b = 2) a + b, sum, globalenv(),
  if (maybe()) one(held) else local({ e <- new.env(); e$inside <- one(held); e }), as.name("sym"), expression(a, b + 1), structure(pairlist(a = 1, 2, b = "c"), label = if (maybe()) "L", class = if (maybe()) "odd"), compiler::cmpfun(function(x) { for (i in x) x <- x + i; x }),
  lm(mpg ~ wt, mtcars))
# Shared by what is in a file, which then refers to one it has already
held <- list(new.env(), structure(new.env(), class = "R6"), structure(new.env(), class = "other"))
setClass("Shape", representation(sides = "numeric", name = "character"))
setClass("Listed", contains = "list", representation(note = "character"))
s4 <- function() if (maybe()) new("Shape", sides = rnorm(3), name = word()) else new("Listed", list(1, "b"), note = word())
frame <- function(n = len()) {
  x <- lapply(seq_len(sample.int(5, 1)), function(i) { repeat { v <- dressed(atomic(n)); if (is.null(dim(v)) && length(v) == n) return(v) } })
  names(x) <- vapply(seq_along(x), function(i) word(), "")
  attr(x, "row.names") <- switch(sample.int(3, 1), .set_row_names(n), paste0("row", seq_len(n)), seq_len(n) * 2L)
  class(x) <- if (maybe(0.3)) c("tbl_df", "tbl", "data.frame") else "data.frame"
  x
}
thing <- function(depth = 0) {
  kind <- runif(1)
  if (depth < 5 && kind < 0.35) {
    x <- lapply(seq_len(sample(0:6, 1)), function(i) thing(depth + 1))
    if (maybe()) names(x) <- vapply(seq_along(x), function(i) word(), "")
    if (maybe(0.1)) class(x) <- "listed"
    return(x)
  }
  if (kind < 0.55) return(frame())
  if (kind < 0.62) return(other())
  if (kind < 0.65) return(s4())
  dressed(atomic())
}
for (i in seq_len(as.integer(args[2]))) {
  how <- one(c("gzip", "bzip2", "xz", "zstd", "none"))
  version <- one(c(2L, 3L, 3L))
  file <- file.path(args[1], paste0("random", i))
  if (maybe(0.75)) {
    if (maybe(0.2)) writeBin(serialize(thing(), NULL, ascii = one(c(TRUE, NA)), version = version), paste0(file, ".rds"))
    else saveRDS(thing(), paste0(file, ".rds"), compress = if (how == "none") FALSE else how, version = version)
  } else {
    first <- thing(); .second <- thing()
    save(first, .second, file = paste0(file, ".rda"), version = version, ascii = maybe(0.2), compress = if (how == "none") FALSE else how)
  }
}
