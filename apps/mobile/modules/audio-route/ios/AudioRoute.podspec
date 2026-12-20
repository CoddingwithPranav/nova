Pod::Spec.new do |s|
  s.name           = 'AudioRoute'
  s.version        = '0.1.0'
  s.summary        = 'Nova voice routing (Android implementation; iOS is a stub).'
  s.description    = 'Nova voice routing (Android implementation; iOS is a stub).'
  s.license        = 'UNLICENSED'
  s.author         = 'homelab'
  s.homepage       = 'https://nova.example.com'
  s.platforms      = { :ios => '16.4' }
  s.swift_version  = '5.9'
  s.source         = { git: '' }
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.source_files = "**/*.{h,m,swift}"
end
