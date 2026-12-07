; Definitions, calls and import bindings for TypeScript and TSX.
;
; A definition is captured as @definition.<kind> with its name as @name. A definition
; without @name is a default export. Which definitions become symbols (top level, class
; members, namespace members) is decided in extract.ts; this file only says where to look.

; --- functions ---------------------------------------------------------------------------
(function_declaration name: (identifier) @name) @definition.function
(generator_function_declaration name: (identifier) @name) @definition.function
(variable_declarator
  name: (identifier) @name
  value: [(arrow_function) (function_expression) (generator_function)]) @definition.function
(export_statement
  value: [(arrow_function) (function_expression) (generator_function)]) @definition.function

; --- classes -----------------------------------------------------------------------------
(class_declaration name: (type_identifier) @name) @definition.class
(abstract_class_declaration name: (type_identifier) @name) @definition.class
(export_statement value: (class)) @definition.class

; --- class members -----------------------------------------------------------------------
(method_definition
  name: [(property_identifier) (private_property_identifier)] @name) @definition.method
(abstract_method_signature name: (property_identifier) @name) @definition.method
(public_field_definition
  name: [(property_identifier) (private_property_identifier)] @name
  value: [(arrow_function) (function_expression)]) @definition.method

; --- types -------------------------------------------------------------------------------
(interface_declaration name: (type_identifier) @name) @definition.interface
(type_alias_declaration name: (type_identifier) @name) @definition.type_alias
(enum_declaration name: (identifier) @name) @definition.enum
(internal_module name: (identifier) @name) @definition.module

; --- variables (kept only when exported; see extract.ts) ---------------------------------
(lexical_declaration (variable_declarator name: (identifier) @name) @definition.variable)
(variable_declaration (variable_declarator name: (identifier) @name) @definition.variable)

; --- what a piece of code uses -----------------------------------------------------------
(call_expression function: [(identifier) (member_expression)] @callee)
(new_expression constructor: [(identifier) (member_expression)] @callee)

(import_clause (identifier) @import.name)
(namespace_import (identifier) @import.name)
(import_specifier !alias name: (identifier) @import.name)
(import_specifier alias: (identifier) @import.name)
