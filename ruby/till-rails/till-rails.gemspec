# frozen_string_literal: true

require_relative "../till/lib/till/version"

Gem::Specification.new do |spec|
  spec.name = "till-rails"
  spec.version = Till::VERSION
  spec.authors = ["Joe Gaudet"]
  spec.email = ["joe@joegaudet.com"]

  spec.summary = "Till for Rails: config/till.rb at boot, the boot check and till_public_config_tag."
  spec.description = "A Railtie that loads config/till.rb before the initializers, stops the boot when a key " \
                     "is missing or invalid, and a view helper for the browser config of Ember inject mode."
  spec.homepage = "https://ember-workbench.dev/till/"
  spec.license = "MIT"
  spec.required_ruby_version = ">= 3.3"

  spec.metadata["homepage_uri"] = spec.homepage
  spec.metadata["source_code_uri"] = "https://github.com/ember-workbench/till"
  spec.metadata["bug_tracker_uri"] = "https://github.com/ember-workbench/till/issues"
  spec.metadata["rubygems_mfa_required"] = "true"

  spec.files = Dir["lib/**/*.rb", "sig/**/*.rbs", "LICENSE", "README.md"]
  spec.require_paths = ["lib"]

  spec.add_dependency "actionview", ">= 7.1", "< 9"
  spec.add_dependency "railties", ">= 7.1", "< 9"
  spec.add_dependency "till", Till::VERSION
end
