
This are instructions for agents inside SPL Language project.


# Always start with SPECIFICATION

Use will seed the changes required in preliminary `SPEC.md`. Your role is to make specification free from ambiguities and logical errors, including:

- feasibility
- inconsistency with existing codebase
- breaking changes
- soundness and correctness
- industry standards and best practices

Ask user questions until no errors and gaps in reasoning remain. Do this in top down manner, while founding decisions lead to natural consequences which lead to another second level decisions and so on.

Hypothesise what will be the results and inform user up front of the consequences.

Stress test the specification for corner cases, malfunctioning, paradoxes and so on. 

# Implement according to SPEC in interations

Implement changes in concentric evolutionary iterations. Start from the core working MVP and then add more functionality. Before work create task list `SPRINTS.md` on each completion check the checkboxes. After finishing implementation stress test the solution and inform user.


# Implementing packages

For code generation guidelines read

[SKILL](skills/spl-lang/SKILL.md)