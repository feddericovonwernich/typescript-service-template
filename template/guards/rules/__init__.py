"""The registry: every rule the runner checks. Add a module's RULES here when you add one.

Pattern rules are declared in guards/config.json, not here. To drop a kit rule, remove it here, move its HISTORY.md entry to Retired, and delete its module and
its check in guards/checks/ in the same change.
"""
from . import architecture, fakes, generated, history, layout, links, patterns, settings, size, skills, toolchain, typecheck, versions

RULES = (size.RULES + links.RULES + layout.RULES + skills.RULES + generated.RULES + history.RULES
         + settings.RULES + architecture.RULES + versions.RULES + fakes.RULES + typecheck.RULES + toolchain.RULES)


def registry(config=None):
    """The kit's rules, plus one rule for each pattern in the configuration."""
    return patterns.registry(RULES, config)
