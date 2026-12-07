; Imports and the places where code uses a name, for Python.
; Same conventions as typescript.scm.

; --- imports -----------------------------------------------------------------------------
(import_statement) @import
(import_from_statement) @import

; --- uses --------------------------------------------------------------------------------
(call function: [(identifier) (attribute)] @reference.call)
(class_definition
  superclasses: (argument_list [(identifier) (attribute)] @reference.extends))

; --- names that are not worth looking up -------------------------------------------------
(parameters (identifier) @local)
(default_parameter name: (identifier) @local)
(typed_parameter (identifier) @local)
(typed_default_parameter name: (identifier) @local)
(list_splat_pattern (identifier) @local)
(dictionary_splat_pattern (identifier) @local)
(lambda_parameters (identifier) @local)
(assignment left: (identifier) @local)
(assignment left: (pattern_list (identifier) @local))
(for_statement left: (identifier) @local)
(for_statement left: (pattern_list (identifier) @local))
(for_in_clause left: (identifier) @local)
(as_pattern alias: (as_pattern_target (identifier) @local))

; The name of a definition belongs to the scope around it, not to its own.
(function_definition name: (identifier) @local.outer)
