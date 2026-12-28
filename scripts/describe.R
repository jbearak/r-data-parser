# Describes what R reads from .rds and .rda files, one line of JSON a file, for
# test/describe.mjs to check this package's reading against:
#   Rscript scripts/describe.R out.jsonl file ...
# Vectors longer than `inline` are given as the SHA-256 of their bytes. Numbers are
# given bit by bit. Needs jsonlite, and R 4.5 or later.
inline <- 200L
text <- function(x) as.character(jsonlite::toJSON(enc2utf8(x), auto_unbox = TRUE))
texts <- function(x) {
  out <- vapply(x, function(one) if (is.na(one)) "null" else text(one), "", USE.NAMES = FALSE)
  paste0("[", paste(out, collapse = ","), "]")
}
hash <- function(bytes) unname(tools::sha256sum(bytes = bytes))
numbers <- function(x) {
  size <- if (is.complex(x)) 16L else if (is.double(x)) 8L else if (is.raw(x)) 1L else 4L
  bytes <- if (is.raw(x)) x else writeBin(if (is.logical(x)) as.integer(x) else x, raw(), endian = "big")
  if (length(x) > inline) return(paste0('"', hash(bytes), '"'))
  hex <- if (length(x)) apply(matrix(as.character(bytes), size), 2, paste, collapse = "") else character()
  texts(hex)
}
strings <- function(x) {
  if (length(x) <= inline) return(texts(x))
  x <- enc2utf8(x)
  paste0('"', hash(charToRaw(enc2utf8(paste(ifelse(is.na(x), "\001", x), collapse = "\n")))), '"')
}
items <- function(x) paste0("[", paste(vapply(x, describe, ""), collapse = ","), "]")
describe <- function(x) {
  if (missing(x)) return('{"type":"null"}')
  type <- typeof(x)
  bare <- function(type) paste0('{"type":"', type, '"}')
  # Not those that a file only names, as a package's
  if (type == "environment" && nzchar(environmentName(x))) return(bare("environment"))
  if (type %in% c("externalptr", "weakref")) return(bare("pointer"))
  if (type == "NULL") return(bare("null"))
  if (type == "symbol") return(paste0('{"type":"symbol","name":', text(as.character(x)), "}"))
  kept <- attributes(x)
  # Not the names that are a pairlist's or a call's tags
  if (type %in% c("pairlist", "language")) kept$names <- NULL
  if (is.data.frame(x)) kept$row.names <- .row_names_info(x, 0L)
  if (type %in% c("S4", "object") || isS4(x) && type != "list") value <- '"type":"s4"'
  else if (type == "environment") value <- '"type":"environment"'
  else if (type %in% c("closure", "builtin", "special")) value <- '"type":"function"'
  else if (type %in% c("language", "expression", "promise")) value <- '"type":"language"'
  else if (type == "pairlist") {
    tags <- names(x)
    plain <- lapply(seq_along(x), function(i) x[[i]])
    value <- paste0('"type":"pairlist","tags":', texts(if (is.null(tags)) rep("", length(x)) else tags), ',"values":', items(plain))
  }
  else if (type == "list") value <- paste0('"type":"list","values":', items(unclass(x)))
  else if (type == "character") value <- paste0('"type":"character","length":', length(x), ',"values":', strings(as.vector(unclass(x))))
  else value <- paste0('"type":"', type, '","length":', length(x), ',"values":', numbers(as.vector(unclass(x))))
  # As they are stored, which attributes<- on a data frame would not keep
  named <- if (length(kept)) {
    kept <- kept[order(names(kept), method = "radix")]
    paste0(',"attributes":{', paste0(vapply(names(kept), text, ""), ":", vapply(kept, describe, ""), collapse = ","), "}")
  }
  paste0("{", value, named, "}")
}
read <- function(file) {
  magic <- readBin(file, raw(), 6)
  first <- function(...) { con <- gzfile(file, "rb"); on.exit(close(con)); readChar(con, 3, useBytes = TRUE) }
  if (identical(tryCatch(first(), error = function(e) ""), "RDX") || identical(tryCatch(first(), error = function(e) ""), "RDA")) {
    env <- new.env()
    names <- load(file, env)
    # As saved: a list, whose order load() keeps
    values <- lapply(names, function(name) describe(env[[name]]))
    return(paste0('"objects":[', paste0('{"name":', vapply(names, text, ""), ',"value":', values, "}", collapse = ","), "]"))
  }
  paste0('"objects":[{"name":"","value":', describe(readRDS(file)), "}]")
}
args <- commandArgs(trailingOnly = TRUE)
if (length(args)) {
  options(warn = -1, expressions = 50000)
  files <- if (length(args) == 2 && grepl("[.]txt$", args[2])) readLines(args[2]) else args[-1]
  out <- file(args[1], "wb")
  for (file in files) {
    what <- tryCatch(suppressMessages(read(file)), error = function(e) paste0('"error":', text(conditionMessage(e))))
    writeLines(paste0('{"file":', text(file), ",", what, "}"), out, useBytes = TRUE)
  }
  close(out)
}
