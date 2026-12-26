import React, { useRef } from 'react';
import { Camera } from 'lucide-react';

// "Take photo" button. On phones the `capture` attribute opens the camera directly
// (one photo per tap; tap again for the next page). Desktop browsers ignore it and
// show a normal image picker, so the button still works there.
//
// props:
//   onFiles(File[])  called with the captured photo(s)
//   facing           'environment' (back camera, documents) | 'user' (front, selfie)
//   label            button text
//   className        button classes
//   disabled
const CameraCaptureButton = ({ onFiles, facing = 'environment', label = 'Take photo', className = '', disabled = false, iconClassName = 'w-3.5 h-3.5' }) => {
  const inputRef = useRef(null);
  return (
    <>
      <button type="button" disabled={disabled} onClick={() => inputRef.current?.click()} className={className}>
        <Camera className={iconClassName} />
        {label}
      </button>
      <input
        ref={inputRef}
        type="file"
        accept="image/*"
        capture={facing}
        className="hidden"
        onChange={(e) => {
          const files = Array.from(e.target.files || []);
          e.target.value = ''; // allow the same slot to be used again
          if (files.length) onFiles(files);
        }}
      />
    </>
  );
};

export default CameraCaptureButton;
