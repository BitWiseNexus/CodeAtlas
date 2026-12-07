; Definitions, calls and import bindings for Python.
; Same conventions as typescript.scm. A function defined directly in a class body becomes
; a method in extract.ts.

(function_definition name: (identifier) @name) @definition.function
(class_definition name: (identifier) @name) @definition.class

; Module-level names: `LIMIT = 5` and `limit: int = 5`.
(module (expression_statement (assignment left: (identifier) @name) @definition.variable))

; --- what a piece of code uses -----------------------------------------------------------
(call function: [(identifier) (attribute)] @callee)

(import_statement name: (dotted_name (identifier) @import.name))
(import_statement name: (aliased_import alias: (identifier) @import.name))
(import_from_statement name: (dotted_name (identifier) @import.name))
(import_from_statement name: (aliased_import alias: (identifier) @import.name))
